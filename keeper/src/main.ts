// Posts prices, runs the one-bit checks that fill orders and close positions, settles closes the
// traders asked for, and sends withdrawals. It never sees an order or a position: all it can decrypt
// is the yes/no answer of a check and the amount of a withdrawal, which leaves in public anyway.
import { writeFile } from 'node:fs/promises';

import { parseEventLogs, type Abi, type Hex, type TransactionReceipt } from 'viem';

import { blindspotExchangeAbi, priceFeedAbi } from '../../app/src/generated/abis.ts';
import { account, deployment, fhevm, markets, publicClient, settings, walletClient } from './config.ts';
import { fetchPrices } from './prices.ts';

const Status = { Resting: 1, Open: 2, Closing: 3 } as const;
const exchange = { address: deployment.exchange, abi: blindspotExchangeAbi } as const;
const feed = { address: deployment.priceFeed, abi: priceFeedAbi } as const;

const posted = new Map<number, { price: bigint; at: number }>();
const lastChecked = new Map<bigint, { round: bigint; at: number }>();
const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);
const reason = (error: unknown) =>
  (error as { shortMessage?: string }).shortMessage ?? (error instanceof Error ? error.message : String(error));

// Transactions go out one at a time so that their nonces never clash. Urgent ones (prices, answers
// that fill or close, withdrawals) always go before routine checks, so a long list of checks cannot
// make prices stale or let a "yes" expire.
type Lane = 'urgent' | 'routine';
type Job = { run: () => Promise<TransactionReceipt>; resolve: (r: TransactionReceipt) => void; reject: (e: unknown) => void };
const lanes: Record<Lane, Job[]> = { urgent: [], routine: [] };
let draining = false;

function send(contract: { address: Hex; abi: Abi }, functionName: string, args: unknown[], lane: Lane = 'urgent') {
  return new Promise<TransactionReceipt>((resolve, reject) => {
    lanes[lane].push({ run: () => sendNow(contract, functionName, args), resolve, reject });
    void drain();
  });
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    for (let job = lanes.urgent.shift() ?? lanes.routine.shift(); job; job = lanes.urgent.shift() ?? lanes.routine.shift()) {
      try {
        job.resolve(await job.run());
      } catch (error) {
        job.reject(error);
      }
    }
  } finally {
    draining = false;
  }
}

async function sendNow(contract: { address: Hex; abi: Abi }, functionName: string, args: unknown[]) {
  // Offer twice the quoted price: busy BNB testnet nodes refuse transactions priced at the floor.
  const gasPrice = (await publicClient.getGasPrice()) * 2n;
  const { request } = await publicClient.simulateContract({ ...contract, functionName, args, account, gasPrice });
  const hash = await walletClient.writeContract(request);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${functionName} failed in ${hash}`);
  return receipt;
}

async function activePositions() {
  const ids: bigint[] = [];
  const page = 200n;
  for (let offset = 0n; ; offset += page) {
    const batch = await publicClient.readContract({ ...exchange, functionName: 'activePositions', args: [offset, page] });
    ids.push(...batch);
    if (batch.length < page) break;
  }
  return Promise.all(
    ids.map(async (id) => ({
      id,
      position: await publicClient.readContract({ ...exchange, functionName: 'getPosition', args: [id] }),
    })),
  );
}

type Active = Awaited<ReturnType<typeof activePositions>>;

async function postPrices(active: Active) {
  const prices = await fetchPrices();
  // Markets where an order or a close waits for a price newer than the latest one.
  const rounds = new Map<number, bigint>();
  for (const { position } of active) {
    if (!rounds.has(position.marketId)) {
      rounds.set(position.marketId, await publicClient.readContract({ ...feed, functionName: 'latestRound', args: [BigInt(position.marketId)] }));
    }
  }
  const waiting = new Set(
    active
      .filter(({ position }) => {
        const round = rounds.get(position.marketId)!;
        return position.status === Status.Closing || (position.status === Status.Resting && position.submitRound >= round);
      })
      .map(({ position }) => position.marketId),
  );
  const due = [...prices].filter(([id, price]) => {
    const last = posted.get(id);
    if (!last || waiting.has(id) || Date.now() - last.at > settings.heartbeatMs) return true;
    return Math.abs(Number(price - last.price)) / Number(last.price) >= settings.moveThreshold;
  });
  if (due.length === 0) return;
  await send(feed, 'post', [due.map(([id]) => BigInt(id)), due.map(([, price]) => price)]);
  for (const [id, price] of due) posted.set(id, { price, at: Date.now() });
  log(`posted ${due.map(([id, price]) => `${markets[id]!.symbol} ${Number(price) / 1e8}`).join(', ')}`);
}

async function runCheck(id: bigint) {
  const started = Date.now();
  const receipt = await send(exchange, 'requestCheck', [id], 'routine');
  const [event] = parseEventLogs({ abi: blindspotExchangeAbi, eventName: 'CheckRequested', logs: receipt.logs });
  if (!event) throw new Error(`no check event for position #${id}`);
  const { checkId, kind, answer } = event.args;
  const { clearValues, checkSignaturesArgs } = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [answer] });
  const yes = clearValues[0].value === true;
  const label = kind === 0 ? (yes ? 'fill' : 'wait') : yes ? 'close' : 'keep';
  log(`check #${checkId} on #${id}: ${label} (${Date.now() - started} ms)`);
  // A "no" changes nothing on-chain, so it is not worth a transaction.
  if (yes) await send(exchange, 'finalizeCheck', [checkId, true, checkSignaturesArgs.decryptionProof]);
}

async function sendWithdrawals() {
  const ids = await publicClient.readContract({ ...exchange, functionName: 'pendingWithdrawals', args: [0n, 50n] });
  for (const id of ids) {
    if (busy.has(-id)) continue;
    busy.add(-id);
    void (async () => {
      const [, , , amount] = await publicClient.readContract({ ...exchange, functionName: 'withdrawals', args: [id] });
      const { clearValues, checkSignaturesArgs } = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [amount] });
      await send(exchange, 'finalizeWithdrawal', [id, clearValues[0].value, checkSignaturesArgs.decryptionProof]);
      log(`sent withdrawal #${id}`);
    })()
      .catch((error: unknown) => log(`withdrawal #${id}: ${reason(error)}`))
      .finally(() => busy.delete(-id));
  }
}

/** Positions (and, negated, withdrawals) being worked on. Decrypting takes seconds, so work overlaps. */
const busy = new Set<bigint>();

async function tick() {
  // Each step runs even when another fails: a broken price source must not hold up withdrawals or
  // closes that already have their price.
  try {
    await postPrices(await activePositions());
  } catch (error) {
    log(`posting prices failed: ${reason(error)}`);
  }
  try {
    await sendWithdrawals();
  } catch (error) {
    log(`withdrawals failed: ${reason(error)}`);
  }
  const active = await activePositions();
  const ids = new Set(active.map(({ id }) => id));
  for (const id of lastChecked.keys()) if (!ids.has(id)) lastChecked.delete(id);
  for (const entry of active) {
    if (busy.has(entry.id)) continue;
    busy.add(entry.id);
    void handle(entry).finally(() => busy.delete(entry.id));
  }
}

async function handle({ id, position }: Active[number]) {
  try {
    const round = await publicClient.readContract({ ...feed, functionName: 'latestRound', args: [BigInt(position.marketId)] });
    if (position.status === Status.Closing && round >= position.closeRound) {
      await send(exchange, 'executeClose', [id]);
      log(`closed position #${id}`);
      return;
    }
    const resting = position.status === Status.Resting;
    if (!(resting ? round > position.submitRound : position.status === Status.Open)) return;
    // Check once per new price, and a resting order no more than every so often: an order that never
    // fills, or a rejected one, must not cost a transaction on every price.
    const last = lastChecked.get(id);
    const wait = resting && last ? settings.restingCheckMs : 0;
    if (last && (last.round === round || Date.now() - last.at < wait)) return;
    if (lanes.routine.length >= settings.maxQueuedChecks) return;
    lastChecked.set(id, { round, at: Date.now() });
    await runCheck(id);
  } catch (error) {
    // One bad position must not stop the others.
    log(`position #${id}: ${reason(error)}`);
  }
}

log(`keeper ${account.address} on chain ${walletClient.chain.id}, exchange ${deployment.exchange}`);
await fhevm.ready;
let running = true;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => (running = false));
while (running) {
  try {
    await tick();
    // The container health check looks at the age of this file.
    if (process.env.ALIVE_FILE) await writeFile(process.env.ALIVE_FILE, '');
  } catch (error) {
    log(`tick failed: ${reason(error)}`);
  }
  await new Promise((resolve) => setTimeout(resolve, settings.tickMs));
}
