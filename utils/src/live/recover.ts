import { erc20Abi, getAddress, multicall3Abi, type ContractFunctionParameters } from 'viem';

import type { Address, Hex } from '../api.ts';
import { ASSETS, RELAY_LIST } from '../chain.ts';
import { confidentialAssetAbi, snapRelayAbi } from '../generated/abis.ts';
import { LOGS_MAX_ADDRESSES, LOGS_MAX_BLOCKS } from '../rpc.ts';
import type { LiveModuleDeps } from './deps.ts';

/**
 * After a restore (live mode): finds the wallet's used sub-wallets and receive addresses again, and moves the
 * relay voucher counter past every deposit the wallet made, so no one-time address and no voucher secret is
 * handed out twice. Local records (labels, requests, relay tickets) are not on-chain and don't come back; a
 * relay transfer in flight can't be resumed, because which recipient its voucher was locked to is not recoverable.
 *
 * In this order, each step saved as it goes (a reload resumes the scan instead of restarting it):
 * 1. Sub-wallets, the part the user sees: each candidate address is checked on its own (at most two requests, never
 *    naming another of the wallet's addresses), stopping after GAP unused ones in a row. Each used one is added to the
 *    records the moment it is found, so the lists show it straight away.
 * 2. Every relay event since deployment, read without naming any address (the RPC learns nothing about which are
 *    ours). An address that deposited into or withdrew from a relay is used even if it holds nothing now; that may
 *    reveal a sub-wallet step 1 missed (checked again from the events, no request unless it extends the gap).
 * 3. Receive addresses, the same way. 4. The voucher counter.
 *
 * Through the mixnet the tunnel behaves like one serial pipe (requests sent together come back one after another),
 * so the scan sends few requests, a couple at a time, and can wait for the app's first balance read before its first.
 */

/** Unused addresses in a row after which a branch is considered done (like a BIP-44 gap limit). */
const GAP = 5;
/** Deposit attempts that never reached the chain used voucher numbers too, so the counter skips well past the count. */
const VOUCHER_MARGIN = 20;
/** Most sweeps the backend sends for one receive address (MAX_PER_ADDRESS in backend/src/sweep.ts). */
const SWEEPS_PER_ADDRESS = 4;
/** A little before the relay went live on BNB testnet (around block 149,767,640 on 2026-12-21); no relay event is older. */
const RELAY_FROM_BLOCK = 149_750_000n;
const ZERO_HANDLE = `0x${'0'.repeat(64)}` as Hex;
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as Address;

/**
 * Relay log reads in flight at once: two JSON-RPC batches of 40 (live/index.ts). The scan's 5,000-block ranges since
 * the relay went live (about 270,000 blocks on 2026-12-23) then take two or three round trips, not one per range.
 */
const SCAN_PARALLEL = 80;
/**
 * Candidate addresses checked at once, each with its own one or two requests in turn: at most two of the scan's
 * requests in flight, so none queues in the tunnel long enough to reach the RPC timeout (25 s through the mixnet).
 */
const CHECK_PARALLEL = 2;
/** The longest the scan waits for RecoveryOptions.startAfter, so a balance read that never answers can't hold it. */
const START_WAIT_MAX_MS = 90_000;
/** The sealed record holding an unfinished scan's progress (listed in records.ts so keys.forget deletes it). */
const PROGRESS_RECORD = 'recoveryscan';
/** Progress older than this is dropped and the scan starts over: an address found unused then may be used now. */
const PROGRESS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

type Branch = 'sub' | 'receive';

/** An unfinished scan, sealed in the local records like every other record naming the wallet's addresses. */
interface Progress {
  v: 1;
  startedAt: number;
  /** Per branch, candidate index -> whether it was found used (by its own reads, not counting relay events). */
  checked: Record<Branch, Record<string, boolean>>;
  /** Nonces read on the way, by address (for the voucher bound when the RPC pruned old relay events). */
  nonces: Record<string, number>;
  /** Step 1 (sub-wallets from their own reads) finished. */
  subsDone: boolean;
  logs: {
    /** Per relay group and 5,000-block range (`${first relay}:${range start}`), the last block read. */
    through: Record<string, string>;
    depositors: Record<string, number>;
    recipients: string[];
    pruned: boolean;
  };
}

interface Activity {
  depositors: Map<Address, number>;
  recipients: Set<Address>;
  pruned: boolean;
}

export interface RecoveryOptions {
  /**
   * The scan's first request waits until this resolves (or rejects), at most START_WAIT_MAX_MS: e.g. the app's first
   * private balance read, so the scan doesn't share the mixnet tunnel with it. Read each time a scan starts (also when
   * a reload resumes one). Default: none, the scan starts at once.
   */
  startAfter?: () => Promise<unknown>;
  /** Overrides START_WAIT_MAX_MS (tests). */
  startWaitMaxMs?: number;
}

export interface EnsureOptions {
  /**
   * 'subwallets': resolve once the sub-wallets the scan finds from their own reads are in the records (step 1), not
   * when the whole scan is done. For lists worth reading again; never before handing out a new address or voucher.
   *
   * 'subindex': resolve once the next sub-wallet index (the highest recorded one + 1) is known to be unused, without
   * waiting for the scan or its start gate: that candidate is read on its own (one or two requests naming only it), and
   * while it turns out used it is recorded as recovered and the next one is read. For handing out a new sub-wallet
   * (subWallets.create) right after a restore; never for a voucher or a receive address, which need the whole scan.
   */
  until?: 'subwallets' | 'subindex';
}

/** A sub-wallet record as live/relay.ts stores it (the fields the scan writes). */
interface SubRecord {
  index: number;
  label: string;
  createdAt: number;
  recovered?: boolean;
}

/** The most used sub-wallets in a row 'subindex' records before giving up (each is one or two requests). */
const SUBINDEX_MAX_STEPS = 64;

/**
 * Runs `n` copies of `worker` and waits for all of them. After the first failure the others stop at their next step
 * (`stopped()`), and that failure is thrown once none is running, so nothing of a failed scan runs on behind it.
 */
async function pool(n: number, worker: (stopped: () => boolean) => Promise<void>) {
  let failure: { error: unknown } | null = null;
  const stopped = () => failure !== null;
  await Promise.all(
    Array.from({ length: n }, () =>
      worker(stopped).catch((error: unknown) => {
        failure ??= { error };
      }),
    ),
  );
  if (failure) throw (failure as { error: unknown }).error;
}

const fresh = (): Progress => ({
  v: 1,
  startedAt: Date.now(),
  checked: { sub: {}, receive: {} },
  nonces: {},
  subsDone: false,
  logs: { through: {}, depositors: {}, recipients: [], pruned: false },
});

export function createRecovery(d: Omit<LiveModuleDeps, 'ready'>, options: RecoveryOptions = {}) {
  let running: { all: Promise<void>; subs: Promise<void> } | null = null;
  /**
   * Sub-wallet indices read in this session (by the scan or by 'subindex'), per wallet: whether each was used. Shared,
   * so neither reads an index the other already did. A used one never becomes unused; an unused one is read again
   * before it is handed out.
   */
  const subSeen = new Map<Address, Map<number, boolean>>();
  const seenFor = (main: Address) => {
    let m = subSeen.get(main);
    if (!m) subSeen.set(main, (m = new Map()));
    return m;
  };
  /** The 'subindex' check running now (calls meanwhile share it). */
  let subIndexFlight: { main: Address; p: Promise<void> } | null = null;

  /**
   * Adds sub-wallet `i` to the records as recovered (its name and apps were only on the old device), unless it is there.
   * New sub-wallets take the index after the highest recorded one, so recording the used ones puts the counter past them.
   */
  const recordSub = (i: number, createdAt = Date.now()) =>
    d.records.update<SubRecord[]>('subwallets', [], (list) =>
      list.some((r) => r.index === i) ? list : [...list, { index: i, label: `Account ${i + 1}`, createdAt, recovered: true }].sort((a, b) => a.index - b.index),
    );

  /** The scan's saved progress, or a new one if there is none, it is from an older format or too old. */
  async function loadProgress(): Promise<Progress> {
    const p = await d.records.load<Progress | null>(PROGRESS_RECORD, null).catch(() => null);
    if (!p || p.v !== 1 || !(Date.now() - p.startedAt < PROGRESS_MAX_AGE_MS)) return fresh();
    return p;
  }

  /** Saves `progress` after each change, coalesced: one write at a time, the latest state last. */
  function saver(progress: Progress) {
    let saving: Promise<void> | null = null;
    let dirty = false;
    const persist = (): Promise<void> => {
      dirty = true;
      saving ??= (async () => {
        while (dirty) {
          dirty = false;
          await d.records.save(PROGRESS_RECORD, progress).catch(() => undefined);
        }
      })().finally(() => {
        saving = null;
        if (dirty) void persist();
      });
      return saving;
    };
    const flush = async () => {
      while (saving) await saving;
    };
    return { persist, flush };
  }

  /** Waits for options.startAfter, at most START_WAIT_MAX_MS; never throws. */
  async function startGate() {
    if (!options.startAfter) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, options.startWaitMaxMs ?? START_WAIT_MAX_MS);
    });
    try {
      await Promise.race([
        Promise.resolve()
          .then(() => options.startAfter!())
          .catch(() => undefined),
        cap,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Who deposited into and withdrew from the relays, from the relay events since deployment. Ranges already read
   * (saved in `progress`) are not read again: a resumed scan reads only what it hadn't and the blocks since.
   */
  async function relayActivity(progress: Progress, persist: () => void): Promise<Activity> {
    const logs = progress.logs;
    // Every relay, one per asset, retired ones too: a voucher may be in any of them. In groups the log nodes accept
    // (rpc.ts: at most 5,000 blocks and 10 addresses a read; bsc-prebsc-dataseed serves them, publicnode is the fallback).
    const all = RELAY_LIST.map((r) => getAddress(r.address));
    const groups: Address[][] = [];
    for (let i = 0; i < all.length; i += LOGS_MAX_ADDRESSES) groups.push(all.slice(i, i + LOGS_MAX_ADDRESSES));
    const head = await d.publicClient.getBlockNumber();
    const reads: { relays: Address[]; from: bigint; to: bigint; key: string }[] = [];
    for (let a = RELAY_FROM_BLOCK; a <= head; a += LOGS_MAX_BLOCKS) {
      const b = a + LOGS_MAX_BLOCKS - 1n < head ? a + LOGS_MAX_BLOCKS - 1n : head;
      for (const g of groups) {
        const key = `${g[0]}:${a}`;
        const done = logs.through[key];
        const from = done === undefined ? a : BigInt(done) + 1n;
        if (from <= b) reads.push({ relays: g, from, to: b, key });
      }
    }
    // Many ranges at a time: these reads name only the relays, so they may share a request (the batched client
    // sends ranges asked together as one JSON-RPC batch), and through the mixnet one at a time takes minutes.
    let next = 0;
    await pool(SCAN_PARALLEL, async (stopped) => {
      while (!stopped() && next < reads.length) {
        const { relays, from, to, key } = reads[next++]!;
        const events = await d.publicClient.getContractEvents({ address: relays, abi: snapRelayAbi, fromBlock: from, toBlock: to }).catch((error: unknown) => {
          // Some public nodes have pruned old blocks: skip what they no longer hold, as the backend does.
          if (!/pruned/i.test(String((error as { details?: string }).details ?? error))) throw error;
          logs.pruned = true;
          return [];
        });
        // The range's events and its mark go into the progress together, so a resumed scan never counts one twice.
        for (const l of events) {
          if (l.eventName === 'Deposited') {
            const who = getAddress(l.args.depositor!);
            logs.depositors[who] = (logs.depositors[who] ?? 0) + 1;
          } else if (l.eventName === 'Withdrawn') {
            const to = getAddress(l.args.recipient!);
            if (!logs.recipients.includes(to)) logs.recipients.push(to);
          }
        }
        logs.through[key] = to.toString();
        persist();
      }
    });
    return {
      depositors: new Map(Object.entries(logs.depositors).map(([a, n]) => [a as Address, n])),
      recipients: new Set(logs.recipients as Address[]),
      pruned: logs.pruned,
    };
  }

  /**
   * Whether an address was ever used, from its own reads: one eth_call (Multicall3) with its BNB, every token and
   * every confidential balance handle, naming only this address; then, if it holds nothing, its nonce (it sent or
   * authorized something). Unbatched (deps.ts soloClient): never in a request with another of the wallet's addresses.
   */
  async function readUsed(address: Address): Promise<{ used: boolean; nonce?: number }> {
    const multicallAddress = (d.soloClient.chain?.contracts?.multicall3?.address as Address | undefined) ?? MULTICALL3;
    const contracts: ContractFunctionParameters[] = [
      { address: multicallAddress, abi: multicall3Abi, functionName: 'getEthBalance', args: [address] },
      ...Object.values(ASSETS).flatMap((a): ContractFunctionParameters[] => [
        { address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [address] },
        { address: a.confidential, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [address] },
      ]),
    ];
    const results = await d.soloClient.multicall({ allowFailure: true, multicallAddress, batchSize: 32_768 /* one eth_call however many assets */, contracts });
    // A confidential balance handle that isn't zero means the address has held the token (amounts stay hidden).
    const holds = (results as { status: string; result?: unknown }[]).some(
      (r) => r.status === 'success' && (typeof r.result === 'bigint' ? r.result > 0n : typeof r.result === 'string' && r.result !== ZERO_HANDLE),
    );
    if (holds) return { used: true };
    const nonce = await d.soloClient.getTransactionCount({ address });
    return { used: nonce > 0, nonce };
  }

  async function run(subsFound: () => void) {
    await startGate();
    const s = d.session();
    const progress = await loadProgress();
    const { persist, flush } = saver(progress);
    const now = Date.now();
    const derive: Record<Branch, (i: number) => Address> = {
      sub: (i) => s.subWallet(i).address,
      receive: (i) => s.receive(i).address,
    };

    const seen = seenFor(s.main.address);
    async function used(branch: Branch, i: number, activity: Activity | null): Promise<boolean> {
      const address = derive[branch](i);
      if (activity && (activity.depositors.has(address) || activity.recipients.has(address))) return true;
      const known = progress.checked[branch][i] ?? (branch === 'sub' ? seen.get(i) : undefined);
      if (known !== undefined) {
        if (progress.checked[branch][i] === undefined) {
          progress.checked[branch][i] = known;
          persist();
        }
        return known;
      }
      const r = await readUsed(address);
      progress.checked[branch][i] = r.used;
      if (branch === 'sub') seen.set(i, r.used);
      if (r.nonce !== undefined) progress.nonces[address] = r.nonce;
      persist();
      return r.used;
    }

    // Saved the moment each is found, so the lists show it while the scan goes on. New sub-wallets and receive
    // addresses take the index after the highest recorded one, so recording the used ones puts the counters past them.
    const record: Record<Branch, (i: number) => Promise<unknown>> = {
      // Marked recovered: their names and apps were only on the old device, so the app can offer them to an app.
      sub: (i) => recordSub(i, now),
      receive: (i) =>
        d.records.update<{ index: number; label?: string; createdAt: number }[]>('receive', [], (list) =>
          list.some((r) => r.index === i) ? list : [...list, { index: i, createdAt: now }].sort((a, b) => b.index - a.index),
        ),
    };

    /**
     * Every used index up to GAP unused ones in a row after the last used one, CHECK_PARALLEL candidates at a time
     * (each on its own requests). Indices already checked (this run or before a reload) cost no request.
     */
    async function scan(branch: Branch, activity: Activity | null) {
      const found: number[] = [];
      let last = -1;
      let next = 0;
      await pool(CHECK_PARALLEL, async (stopped) => {
        while (!stopped() && next <= last + GAP) {
          const i = next++;
          if (!(await used(branch, i, activity))) continue;
          found.push(i);
          if (i > last) last = i;
          await record[branch](i);
        }
      });
      return found.sort((a, b) => a - b);
    }

    try {
      // 1. Sub-wallets first, from their own reads: what the user is waiting to see.
      if (!progress.subsDone) {
        await scan('sub', null);
        progress.subsDone = true;
        persist();
      }
      subsFound();
      // 2. The relay events. 3. Sub-wallets again with them (no request unless one extends the gap), then receive addresses.
      const activity = await relayActivity(progress, persist);
      const subs = await scan('sub', activity);
      const receives = await scan('receive', activity);
      // 4. The voucher counter, past every deposit of ours.
      const ours = [s.main.address, ...subs.map(derive.sub), ...receives.map(derive.receive)];
      let deposits = ours.reduce((n, a) => n + (activity.depositors.get(a) ?? 0), 0);
      if (activity.pruned) {
        // The RPC no longer holds the oldest relay events, so that count may be short. Every deposit is a
        // transaction of the main account or a sub-wallet, or a backend sweep of a receive address: count those.
        const senders = [s.main.address, ...subs.map(derive.sub)];
        const nonces = await Promise.all(senders.map(async (address) => progress.nonces[address] ?? d.soloClient.getTransactionCount({ address })));
        const bound = nonces.reduce((n, x) => n + x, 0) + receives.length * SWEEPS_PER_ADDRESS;
        if (bound > deposits) deposits = bound;
      }
      if (deposits > 0) await d.records.update<number>('voucher', 0, (n) => Math.max(n, deposits + VOUCHER_MARGIN));
    } finally {
      // Whatever got done is kept for the next try (a failed scan runs again from there).
      await flush();
    }
    await d.records.save('recovery', false);
    await d.records.save(PROGRESS_RECORD, null);
  }

  function start() {
    if (running) return running;
    let subsFound!: () => void;
    const subsSignal = new Promise<void>((resolve) => {
      subsFound = resolve;
    });
    const all = run(subsFound).finally(() => {
      running = null;
    });
    // Step 1 done, or the scan ended (failed) before it.
    const subs = Promise.race([subsSignal, all]);
    // Handled here so a scan nobody waits for (started by a listing) never reports an unhandled rejection.
    all.catch(() => undefined);
    subs.catch(() => undefined);
    running = { all, subs };
    return running;
  }

  /**
   * 'subindex': makes sure the next sub-wallet index (highest recorded + 1) is unused. Each candidate is read on its own
   * (readUsed: one request naming only it, a second for its nonce when it holds nothing), never batched with another of
   * the wallet's addresses; a used one is recorded and the next is read. Doesn't wait for the scan or its start gate.
   */
  async function nextSubIndexFree(): Promise<void> {
    const s = d.session();
    const main = s.main.address;
    const seen = seenFor(main);
    // Indices the saved scan progress already found used (a resumed scan): no request for those.
    const saved = await d.records.load<Progress | null>(PROGRESS_RECORD, null).catch(() => null);
    const savedUsed = saved && saved.v === 1 && Date.now() - saved.startedAt < PROGRESS_MAX_AGE_MS ? saved.checked.sub : {};
    for (let step = 0; step < SUBINDEX_MAX_STEPS; step++) {
      const records = await d.records.load<SubRecord[]>('subwallets', []);
      const i = records.length === 0 ? 0 : Math.max(...records.map((r) => r.index)) + 1;
      let isUsed = seen.get(i) === true || savedUsed[i] === true;
      if (!isUsed) {
        // Read again even if found unused earlier: the candidate is about to be handed out.
        isUsed = (await readUsed(s.subWallet(i).address)).used;
        seen.set(i, isUsed);
      }
      if (!isUsed) return;
      await recordSub(i);
    }
    throw new Error("Couldn't find a free account address yet. Try again in a minute.");
  }

  /**
   * Runs the scan if a restore left it to do (it is retried here until it succeeds; a reload resumes it). Resolves
   * when it is done, or with { until: 'subwallets' } once the sub-wallets are in the records, or with
   * { until: 'subindex' } once the next sub-wallet index is known to be free (the scan still runs behind).
   */
  async function ensure(o?: EnsureOptions) {
    if (!(await d.records.load<boolean>('recovery', false))) return;
    const r = start();
    if (o?.until === 'subindex') {
      const main = d.session().main.address;
      if (!subIndexFlight || subIndexFlight.main !== main) {
        const p = nextSubIndexFree().finally(() => {
          if (subIndexFlight?.p === p) subIndexFlight = null;
        });
        subIndexFlight = { main, p };
      }
      return subIndexFlight.p;
    }
    await (o?.until === 'subwallets' ? r.subs : r.all);
  }

  return {
    ensure,
    /**
     * Called right after keys.restore. The scan runs in the background (after RecoveryOptions.startAfter), so the
     * wallet opens at once. Anything that hands out a new voucher, sub-wallet or receive address waits for it (ensure,
     * through ready()). A failed scan leaves the flag set and runs again then, from where it stopped.
     */
    async afterRestore() {
      // A new restore starts a new scan: progress from an earlier one is dropped.
      await d.records.save(PROGRESS_RECORD, null);
      await d.records.save('recovery', true);
      void ensure().catch(() => undefined);
    },
  };
}
