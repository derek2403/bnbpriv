// Posts prices, fills orders, settles closes, and runs the one-bit close check on open positions.
// It never sees a position: the only thing it can decrypt is the yes/no answer of a check.
import { writeFile } from 'node:fs/promises';

import type { Abi, Hex } from 'viem';

import { blindspotExchangeAbi, priceFeedAbi } from '../../app/src/generated/abis.ts';
import { account, deployment, fhevm, markets, publicClient, settings, walletClient } from './config.ts';
import { fetchPrices } from './prices.ts';

const Status = { Pending: 1, Open: 2, Closing: 3 } as const;
const exchange = { address: deployment.exchange, abi: blindspotExchangeAbi } as const;
const feed = { address: deployment.priceFeed, abi: priceFeedAbi } as const;

const posted = new Map<number, { price: bigint; at: number }>();
const lastCheckedRound = new Map<bigint, bigint>();
const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${message}`);
const reason = (error: unknown) =>
  (error as { shortMessage?: string }).shortMessage ?? (error instanceof Error ? error.message : String(error));

// Transactions go out one at a time so that their nonces never clash.
let queue: Promise<unknown> = Promise.resolve();
function send(...call: Parameters<typeof sendNow>) {
  const result = queue.then(() => sendNow(...call));
  queue = result.catch(() => {});
  return result;
}

async function sendNow(contract: { address: Hex; abi: Abi }, functionName: string, args: unknown[]) {
  const { request } = await publicClient.simulateContract({ ...contract, functionName, args, account });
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
  const waiting = new Set(
    active.filter(({ position }) => position.status !== Status.Open).map(({ position }) => position.marketId),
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
  await send(exchange, 'requestCheck', [id]);
  // Anyone may request checks at the same time, so find ours by position.
  const count = await publicClient.readContract({ ...exchange, functionName: 'checkCount' });
  for (let checkId = count; checkId > 0n && checkId > count - 50n; checkId--) {
    const [positionId, , , , flag] = await publicClient.readContract({ ...exchange, functionName: 'checks', args: [checkId] });
    if (positionId !== id) continue;
    const { clearValues, checkSignaturesArgs } = await fhevm.decryptPublicValuesWithSignatures({ encryptedValues: [flag] });
    const shouldClose = clearValues[0].value === true;
    log(`check #${checkId} on position #${id}: ${shouldClose ? 'close' : 'keep'} (${Date.now() - started} ms)`);
    // A "no" changes nothing on-chain, so it is not worth a transaction.
    if (shouldClose) await send(exchange, 'finalizeCheck', [checkId, true, checkSignaturesArgs.decryptionProof]);
    return;
  }
  throw new Error(`no check found for position #${id}`);
}

/** Positions being worked on. Decrypting takes seconds, so work overlaps ticks and other positions. */
const busy = new Set<bigint>();

async function tick() {
  await postPrices(await activePositions());
  const active = await activePositions();
  const ids = new Set(active.map(({ id }) => id));
  for (const id of lastCheckedRound.keys()) if (!ids.has(id)) lastCheckedRound.delete(id);
  for (const entry of active) {
    if (busy.has(entry.id)) continue;
    busy.add(entry.id);
    void handle(entry).finally(() => busy.delete(entry.id));
  }
}

async function handle({ id, position }: Active[number]) {
  try {
    const round = await publicClient.readContract({ ...feed, functionName: 'latestRound', args: [BigInt(position.marketId)] });
    if (position.status === Status.Pending && round >= position.openRound) {
      await send(exchange, 'executeOrder', [id]);
      log(`filled order #${id}`);
    } else if (position.status === Status.Closing && round >= position.closeRound) {
      await send(exchange, 'executeClose', [id]);
      log(`closed position #${id}`);
    } else if (position.status === Status.Open && lastCheckedRound.get(id) !== round) {
      await runCheck(id);
      lastCheckedRound.set(id, round);
    }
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
