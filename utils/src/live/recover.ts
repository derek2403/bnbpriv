import { erc20Abi, getAddress } from 'viem';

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
 * The scan reads every relay event without naming any address (the RPC learns nothing about which are ours),
 * then checks each candidate address in turn, stopping after GAP unused ones in a row.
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

/**
 * Relay log reads in flight at once: two JSON-RPC batches of 40 (live/index.ts). The scan's 5,000-block ranges since
 * the relay went live (about 270,000 blocks on 2026-12-23) then take two or three round trips, not one per range.
 */
const SCAN_PARALLEL = 80;

export function createRecovery(d: Omit<LiveModuleDeps, 'ready'>) {
  let running: Promise<void> | null = null;

  /** Who deposited into and withdrew from the relays, from the relay events since deployment. */
  async function relayActivity() {
    const depositors = new Map<Address, number>();
    const recipients = new Set<Address>();
    let pruned = false;
    // Every relay, one per asset, retired ones too: a voucher may be in any of them. In groups the log nodes accept
    // (rpc.ts: at most 5,000 blocks and 10 addresses a read; bsc-prebsc-dataseed serves them, publicnode is the fallback).
    const all = RELAY_LIST.map((r) => getAddress(r.address));
    const groups: Address[][] = [];
    for (let i = 0; i < all.length; i += LOGS_MAX_ADDRESSES) groups.push(all.slice(i, i + LOGS_MAX_ADDRESSES));
    const head = await d.publicClient.getBlockNumber();
    const reads: [Address[], bigint, bigint][] = [];
    for (let a = RELAY_FROM_BLOCK; a <= head; a += LOGS_MAX_BLOCKS) {
      const b = a + LOGS_MAX_BLOCKS - 1n < head ? a + LOGS_MAX_BLOCKS - 1n : head;
      for (const g of groups) reads.push([g, a, b]);
    }
    // Many ranges at a time: these reads name only the relays, so they may share a request (the batched client
    // sends ranges asked together as one JSON-RPC batch), and through the mixnet one at a time takes minutes.
    let next = 0;
    const worker = async () => {
      while (next < reads.length) {
        const [relays, a, b] = reads[next++]!;
        let logs;
        try {
          logs = await d.publicClient.getContractEvents({ address: relays, abi: snapRelayAbi, fromBlock: a, toBlock: b });
        } catch (error) {
          // Some public nodes have pruned old blocks: skip what they no longer hold, as the backend does.
          if (/pruned/i.test(String((error as { details?: string }).details ?? error))) {
            pruned = true;
            continue;
          }
          throw error;
        }
        for (const l of logs) {
          if (l.eventName === 'Deposited') {
            const who = getAddress(l.args.depositor!);
            depositors.set(who, (depositors.get(who) ?? 0) + 1);
          } else if (l.eventName === 'Withdrawn') {
            recipients.add(getAddress(l.args.recipient!));
          }
        }
      }
    };
    await Promise.all(Array.from({ length: SCAN_PARALLEL }, worker));
    return { depositors, recipients, pruned };
  }

  /** Whether an address was ever used: it sent or authorized something, has code, holds anything, or used the relay. */
  async function used(address: Address, activity: Awaited<ReturnType<typeof relayActivity>>): Promise<boolean> {
    if (activity.depositors.has(address) || activity.recipients.has(address)) return true;
    // Unbatched (deps.ts soloClient): each candidate address is read on its own, never in a request with another.
    // All four reads at once: through the mixnet a round trip costs seconds.
    const [nonce, code, native, results] = await Promise.all([
      d.soloClient.getTransactionCount({ address }),
      d.soloClient.getCode({ address }),
      d.soloClient.getBalance({ address }),
      d.soloClient.multicall({
        allowFailure: true,
        batchSize: 32_768, // one eth_call however many assets
        contracts: Object.values(ASSETS).flatMap((a) => [
          { address: a.underlying, abi: erc20Abi, functionName: 'balanceOf', args: [address] } as const,
          { address: a.confidential, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [address] } as const,
        ]),
      }),
    ]);
    if (nonce > 0 || (code !== undefined && code !== '0x') || native > 0n) return true;
    // A confidential balance handle that isn't zero means the address has held the token (amounts stay hidden).
    return results.some((r) => r.status === 'success' && (typeof r.result === 'bigint' ? r.result > 0n : r.result !== ZERO_HANDLE));
  }

  /**
   * Every used index up to GAP unused ones in a row after the last used one. The candidates that rule needs next are
   * checked together (each still on its own requests, never sharing one), so the scan takes a few rounds, not one
   * per address.
   */
  async function scan(derive: (index: number) => Address, activity: Awaited<ReturnType<typeof relayActivity>>) {
    const found: number[] = [];
    let last = -1;
    for (let next = 0; next <= last + GAP; ) {
      const indices = Array.from({ length: last + GAP + 1 - next }, (_, k) => next + k);
      const usedNow = await Promise.all(indices.map((i) => used(derive(i), activity)));
      indices.forEach((i, k) => {
        if (!usedNow[k]) return;
        found.push(i);
        last = Math.max(last, i);
      });
      next = indices[indices.length - 1]! + 1;
    }
    return found;
  }

  async function run() {
    const s = d.session();
    const activity = await relayActivity();
    // One branch after the other: a round of one branch is up to 20 separate requests through the mixnet, and the
    // user's own reads (Home's balances) share the tunnel with it.
    const subs = await scan((i) => s.subWallet(i).address, activity);
    const receives = await scan((i) => s.receive(i).address, activity);
    const now = Date.now();
    // New sub-wallets and receive addresses take the index after the highest recorded one, so recording the used
    // ones puts the counters past them.
    // Marked recovered: their names and apps were only on the old device, so the app can offer them to an app.
    await d.records.update<{ index: number; label: string; createdAt: number; recovered?: boolean }[]>('subwallets', [], (list) => {
      const have = new Set(list.map((r) => r.index));
      const add = subs.filter((i) => !have.has(i)).map((i) => ({ index: i, label: `Sub-wallet ${i + 1}`, createdAt: now, recovered: true }));
      return [...list, ...add].sort((a, b) => a.index - b.index);
    });
    await d.records.update<{ index: number; label?: string; createdAt: number }[]>('receive', [], (list) => {
      const have = new Set(list.map((r) => r.index));
      const add = receives.filter((i) => !have.has(i)).map((i) => ({ index: i, createdAt: now }));
      return [...list, ...add].sort((a, b) => b.index - a.index);
    });
    const ours = [s.main.address, ...subs.map((i) => s.subWallet(i).address), ...receives.map((i) => s.receive(i).address)];
    let deposits = ours.reduce((n, a) => n + (activity.depositors.get(a) ?? 0), 0);
    if (activity.pruned) {
      // The RPC no longer holds the oldest relay events, so that count may be short. Every deposit is a
      // transaction of the main account or a sub-wallet, or a backend sweep of a receive address: count those.
      const senders = [s.main.address, ...subs.map((i) => s.subWallet(i).address)];
      const nonces = await Promise.all(senders.map((address) => d.soloClient.getTransactionCount({ address })));
      const bound = nonces.reduce((n, x) => n + x, 0) + receives.length * SWEEPS_PER_ADDRESS;
      if (bound > deposits) deposits = bound;
    }
    if (deposits > 0) await d.records.update<number>('voucher', 0, (n) => Math.max(n, deposits + VOUCHER_MARGIN));
    await d.records.save('recovery', false);
  }

  /** Runs the scan if a restore left it to do (it is retried here until it succeeds). */
  async function ensure() {
    if (!(await d.records.load<boolean>('recovery', false))) return;
    running ??= run().finally(() => {
      running = null;
    });
    await running;
  }

  return {
    ensure,
    /**
     * Called right after keys.restore. The scan runs in the background, so the wallet opens at once (through the
     * mixnet the scan takes dozens of requests). Anything that hands out a new voucher, sub-wallet or receive
     * address waits for it (ensure, through ready()). A failed scan leaves the flag set and runs again then.
     */
    async afterRestore() {
      await d.records.save('recovery', true);
      void ensure().catch(() => undefined);
    },
  };
}
