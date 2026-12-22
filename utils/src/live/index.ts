import {
  createPublicClient,
  createWalletClient,
  erc20Abi,
  getAddress,
  http,
  parseAbi,
  type HDAccount,
  type PublicClient,
} from 'viem';
import { bscTestnet } from 'viem/chains';

import type {
  ActionOptions,
  Address,
  AssetSymbol,
  Balance,
  BalancesApi,
  Hex,
  KeyValueStore,
  PaymentsApi,
  SnapConfig,
  SwapsApi,
  SwapStatus,
  SwapTicket,
} from '../api.ts';
import { ASSETS, BATCHERS, CONTRACTS } from '../chain.ts';
import { confidentialAssetAbi, pancakeSwapBatcherAbi, priceFeedAbi, snapOracleAbi } from '../generated/abis.ts';
import { memoryStore } from '../keys.ts';
import type { Session } from '../keys.ts';
import { createAccess } from './access.ts';
import { createApprovals } from './approvals.ts';
import type { LiveModuleDeps, Write } from './deps.ts';
import { createPublicView } from './publicView.ts';
import { createMarkets, MARKETS } from './markets.ts';
import { createPerps, PERPS } from './perps.ts';
import { createPortfolio } from './portfolio.ts';
import { createReceive, createSubWalletRules } from './receive.ts';
import { createRecords } from './records.ts';
import { createRecovery } from './recover.ts';
import { createRelay } from './relay.ts';
import { createRequests, PAYMENT_REQUESTS } from './requests.ts';
import { createZama, type Zama } from './zama.ts';

/**
 * Live mode on BNB testnet. Every request goes through `config.fetch` (the Nym-routed fetch in the apps).
 * Local records (tickets, requests, sub-wallet names) are encrypted at rest (live/records.ts).
 */

const ZERO_HANDLE = `0x${'0'.repeat(64)}` as Hex;
const MARKET: Partial<Record<AssetSymbol, bigint>> = { BNB: 2n, NVDA: 3n, TSLA: 4n }; // PriceFeed market ids
const wbnbAbi = parseAbi(['function deposit() payable']);
/** The OpenZeppelin wrapper's unwrap with an encrypted input (Zama's official wrapper has the same). */
const unwrapAbi = parseAbi(['function unwrap(address from, address to, bytes32 encryptedAmount, bytes inputProof) returns (bytes32)']);

export interface LiveDeps {
  config: SnapConfig;
  session: () => Session;
  /** The store the keys use too (createSnap passes it); defaults to config.storage, else memory. */
  store?: KeyValueStore;
}

export function createLive({ config, session, store: baseStore }: LiveDeps) {
  // Through the Nym mixnet the first requests also wait for the tunnel (20 to 45 s), so reads get a long timeout and
  // one retry rather than viem's 10 s default. Not longer: once connected a read answers in a few seconds, and a
  // tunnel that stops answering is noticed by wallet-ui/nym, not by waiting.
  const transport = http(config.rpcUrl ?? 'https://bsc-testnet-rpc.publicnode.com', {
    ...(config.fetch ? { fetchFn: config.fetch } : {}),
    timeout: config.fetch ? 60_000 : 20_000,
    retryCount: 1,
    // Reads made together go out as one JSON-RPC batch: through the mixnet every round trip costs seconds.
    batch: { batchSize: 40, wait: 25 },
  });
  // Plain contract reads (no sender, no gas) made together are folded into one Multicall3 call as well.
  const publicClient = createPublicClient({ chain: bscTestnet, transport, batch: { multicall: { wait: 25 } } }) as PublicClient;
  // Contracts the session's decryption permit covers: the tokens and payment requests.
  const permitContracts = () => [...Object.values(ASSETS).map((a) => getAddress(a.confidential)), PAYMENT_REQUESTS, PERPS, MARKETS];
  const zama: Zama = createZama(publicClient, permitContracts);
  const wallet = (account: HDAccount) => createWalletClient({ chain: bscTestnet, transport, account });
  const rate = (asset: AssetSymbol) => 10n ** BigInt(ASSETS[asset].underlyingDecimals - ASSETS[asset].decimals);

  /**
   * Sends one transaction from `account`, reporting progress. Offers twice the quoted gas price (testnet nodes
   * refuse the floor). `onSent` gets the hash before the wait for confirmation.
   */
  const write: Write = async (account, call, opts, onSent) => {
    opts?.onProgress?.({ step: 'signing' });
    const gasPrice = (await publicClient.getGasPrice()) * 2n;
    const { request } = await publicClient.simulateContract({ ...call, account, gasPrice } as never);
    opts?.onProgress?.({ step: 'sending' });
    const hash = await wallet(account).writeContract(request as never);
    await onSent?.(hash);
    opts?.onProgress?.({ step: 'confirming' });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`The transaction failed: ${hash}`);
    return { hash };
  };

  async function encryptFor(token: Address, user: Address, amount: bigint, opts?: ActionOptions) {
    opts?.onProgress?.({ step: 'encrypting', detail: 'Hiding the amount' });
    const { handles, inputProof } = await zama.encrypt(token, user, [amount]);
    return { handle: handles[0]!, inputProof };
  }

  async function prices(): Promise<Record<AssetSymbol, number>> {
    const out = { USDC: 1, BNB: 0, NVDA: 0, TSLA: 0 } as Record<AssetSymbol, number>;
    await Promise.all(
      (Object.entries(MARKET) as [AssetSymbol, bigint][]).map(async ([asset, market]) => {
        const [, round] = await publicClient.readContract({ address: CONTRACTS.priceFeed, abi: priceFeedAbi, functionName: 'latest', args: [market] });
        out[asset] = Number(round.price) / 1e8;
      }),
    );
    return out;
  }

  const balances: Pick<BalancesApi, 'private' | 'public' | 'prices'> = {
    async private() {
      const s = session();
      const p = await prices();
      return Promise.all(
        Object.values(ASSETS).map(async (a): Promise<Balance> => {
          const handle = (await publicClient.readContract({
            address: a.confidential, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [s.main.address],
          })) as Hex;
          const amount = handle === ZERO_HANDLE ? 0n : (await zama.decrypt(s.main, a.confidential, [handle]))[0]!;
          return { asset: a.symbol, amount, usd: (Number(amount) / 10 ** a.decimals) * p[a.symbol] };
        }),
      );
    },
    async public(address) {
      const who = address ?? session().main.address;
      const p = await prices();
      return Promise.all(
        Object.values(ASSETS).map(async (a): Promise<Balance> => {
          // Public BNB is the native balance (what pays gas) plus WBNB, which is what unshielding BNB returns and what
          // shielding BNB uses first; the others are the ERC-20 behind each asset.
          const [token, native] = await Promise.all([
            publicClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [who] }),
            a.symbol === 'BNB' ? publicClient.getBalance({ address: who }) : 0n,
          ]);
          const raw = token + native;
          const amount = raw / rate(a.symbol);
          return { asset: a.symbol, amount, usd: (Number(amount) / 10 ** a.decimals) * p[a.symbol] };
        }),
      );
    },
    prices,
  };

  const payments: Pick<PaymentsApi, 'shield' | 'unshield' | 'send'> = {
    async shield(asset, amount, opts) {
      const s = session();
      const a = ASSETS[asset];
      const underlying = amount * rate(asset);
      if (asset === 'BNB') {
        const wbnb = await publicClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [s.main.address] });
        if (wbnb < underlying) await write(s.main, { address: a.underlying, abi: wbnbAbi, functionName: 'deposit', value: underlying - wbnb }, opts);
      }
      const allowance = await publicClient.readContract({ address: a.underlying, abi: erc20Abi, functionName: 'allowance', args: [s.main.address, a.confidential] });
      if (allowance < underlying) await write(s.main, { address: a.underlying, abi: erc20Abi, functionName: 'approve', args: [a.confidential, underlying] }, opts);
      return write(s.main, { address: a.confidential, abi: confidentialAssetAbi, functionName: 'wrap', args: [s.main.address, underlying] }, opts);
    },
    async unshield(asset, amount, opts) {
      const s = session();
      const token = ASSETS[asset].confidential;
      const { handle, inputProof } = await encryptFor(token, s.main.address, amount, opts);
      const result = await write(s.main, { address: token, abi: unwrapAbi, functionName: 'unwrap', args: [s.main.address, s.main.address, handle, inputProof] }, opts);
      // The SNAP! backend finalizes the unwrap once the amount is decrypted; the public tokens follow.
      opts?.onProgress?.({ step: 'unwrapping', detail: 'Public tokens arrive once the amount is decrypted' });
      return result;
    },
    async send(asset, to, amount, opts) {
      const s = session();
      const token = ASSETS[asset].confidential;
      const { handle, inputProof } = await encryptFor(token, s.main.address, amount, opts);
      return write(s.main, {
        address: token,
        abi: parseAbi(['function confidentialTransfer(address to, bytes32 encryptedAmount, bytes inputProof) returns (bytes32)']),
        functionName: 'confidentialTransfer',
        args: [getAddress(to), handle, inputProof],
      }, opts);
    },
  };

  // Local records, encrypted at rest under a key from the unlocked phrase (live/records.ts).
  const records = createRecords(baseStore ?? config.storage ?? memoryStore(), session);

  // ---------------------------------------------------------------- swaps
  type StoredTicket = Omit<SwapTicket, 'amountIn' | 'batchId'> & { amountIn: string; batchId: string; block: string; batcher: Address };
  const loadTickets = () => records.load<StoredTicket[]>('swaps', []);
  const toTicket = (t: StoredTicket): SwapTicket => ({ id: t.id, from: t.from, to: t.to, amountIn: BigInt(t.amountIn), batchId: BigInt(t.batchId), createdAt: t.createdAt });
  const batcherFor = (from: AssetSymbol, to: AssetSymbol) => {
    const b = BATCHERS.find((x) => x.from === from && x.to === to);
    if (!b) throw new Error(`No private swap from ${from} to ${to}`);
    return getAddress(b.batcher);
  };
  const BATCH_STATE = ['pending', 'dispatched', 'settled', 'cancelled'] as const;

  const swaps: Pick<SwapsApi, 'pairs' | 'quote' | 'swap' | 'status' | 'history'> = {
    pairs: () => BATCHERS.map((b) => ({ ...b })),
    async quote(from, to, amountIn) {
      batcherFor(from, to);
      const [fresh, out] = await publicClient.readContract({
        address: CONTRACTS.oracle, abi: snapOracleAbi, functionName: 'quote',
        args: [ASSETS[from].underlying, ASSETS[to].underlying, amountIn * rate(from)],
      });
      const amountOut = out / rate(to);
      const price = Number(amountOut) / Math.max(1, Number(amountIn));
      return { amountOut, price, fresh };
    },
    async swap(from, to, amountIn, opts) {
      const s = session();
      const batcher = batcherFor(from, to);
      const token = ASSETS[from].confidential;
      const { handle, inputProof } = await encryptFor(token, s.main.address, amountIn, opts);
      const batchId = await publicClient.readContract({ address: batcher, abi: pancakeSwapBatcherAbi, functionName: 'currentBatchId' });
      const { hash } = await write(s.main, {
        address: token,
        abi: parseAbi(['function confidentialTransferAndCall(address to, bytes32 encryptedAmount, bytes inputProof, bytes data) returns (bytes32)']),
        functionName: 'confidentialTransferAndCall',
        args: [batcher, handle, inputProof, '0x'],
      }, opts);
      const receipt = await publicClient.getTransactionReceipt({ hash });
      opts?.onProgress?.({ step: 'waiting-batch', detail: 'The batch trades on PancakeSwap in about a minute' });
      const stored: StoredTicket = { id: hash, from, to, amountIn: amountIn.toString(), batchId: batchId.toString(), createdAt: Date.now(), block: receipt.blockNumber.toString(), batcher };
      await records.update<StoredTicket[]>('swaps', [], (list) => [stored, ...list]);
      return toTicket(stored);
    },
    async status(ticket) {
      const s = session();
      const t = (await loadTickets()).find((x) => x.id === ticket.id);
      if (!t) throw new Error('Unknown swap');
      const state = BATCH_STATE[Number(await publicClient.readContract({ address: t.batcher, abi: pancakeSwapBatcherAbi, functionName: 'batchState', args: [BigInt(t.batchId)] }))]!;
      const out: SwapStatus = { state };
      if (state === 'pending') return out;
      const totals = await publicClient.getContractEvents({ address: t.batcher, abi: pancakeSwapBatcherAbi, eventName: 'BatchDispatched', args: { batchId: BigInt(t.batchId) }, fromBlock: BigInt(t.block) });
      if (totals.length === 0) return out;
      // Claimed (or, after a cancel, Quit) by the backend: decrypt what this account received.
      const eventName = state === 'cancelled' ? 'Quit' : 'Claimed';
      const [ev] = await publicClient.getContractEvents({ address: t.batcher, abi: pancakeSwapBatcherAbi, eventName, args: { batchId: BigInt(t.batchId), account: s.main.address }, fromBlock: BigInt(t.block) });
      if (ev && state === 'settled') {
        const amount = (ev as unknown as { args: { amount: Hex } }).args.amount;
        out.state = 'claimed';
        out.amountOut = (await zama.decrypt(s.main, ASSETS[t.to].confidential, [amount]))[0];
      }
      return out;
    },
    async history() {
      return (await loadTickets()).map(toTicket);
    },
  };

  const base = {
    publicClient,
    transport,
    zama,
    records,
    session,
    backendUrl: config.backendUrl ?? 'http://localhost:8787',
    fetch: config.fetch ?? globalThis.fetch.bind(globalThis),
    write,
  };
  const recovery = createRecovery(base);
  const deps: LiveModuleDeps = { ...base, ready: recovery.ensure };

  const subWallets = createRelay({ ...deps, delayMs: config.relayDelayMs, minCrowd: config.relayMinCrowd });
  const requests = createRequests({ ...deps, send: payments.send });
  const perps = createPerps(deps);
  const markets = createMarkets(deps);
  const receive = createReceive(deps);
  const subRules = createSubWalletRules(deps);
  const access = createAccess({ ...deps, prices });
  const approvals = createApprovals({ ...deps, known: async () => (await records.load<{ index: number }[]>('subwallets', [])).map((r) => r.index) });
  const publicView = createPublicView({ ...deps, publicBalances: balances.public });
  const portfolio = createPortfolio({
    privateBalances: balances.private,
    subWalletBalances: async () => (await subWallets.list()).flatMap((w) => w.balances),
    positions: [perps.positions, markets.positions],
  });

  return {
    zama,
    publicClient,
    /** Run after keys.restore: finds used addresses and the voucher counter again (live/recover.ts). */
    afterRestore: recovery.afterRestore,
    /** Deletes wallet `main`'s local records (keys.forget). */
    forgetRecords: (main: Address) => records.forget(main),
    balances: { ...balances, publicView },
    access,
    payments: {
      ...payments,
      ...requests.payments,
      sweepReceive: receive.sweep,
      // The full status (waiting, paid, moving, arrived), including the sweep through the relay.
      async receiveAddresses() {
        const list = await requests.payments.receiveAddresses();
        return Promise.all(list.map(async (r) => ({ ...r, status: await receive.statusOf(r.index) })));
      },
    },
    swaps,
    subWallets: { ...subWallets, ...approvals, setStopLoss: subRules.setStopLoss, rules: subRules.listRules, cancelRule: subRules.cancelRule },
    activity: requests.activity,
    perps,
    markets,
    portfolio,
  };
}
