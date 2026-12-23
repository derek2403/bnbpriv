// What an account shows after one balance read, and when it is read again (accountStore.ts). Pure, no network, no
// React, so the rule is unit-tested (utils/test/account-reads.test.ts).
//
// - A read that answered replaces what was shown.
// - A read that failed never wipes what was known: the balances last read (on this page, or cached on this device)
//   stay, marked with when they were read (`balancesAt`) and the error. An account read through Nym fails now and then
//   (a tunnel still connecting, an exit that stalls), and "Unavailable" for an account that held $50 a minute ago
//   reads as lost money.
// - With nothing known, a failed read shows "Reading…" (pending) and is read again soon; only after
//   UNAVAILABLE_AFTER failures in a row does it say "Unavailable" (balancesError, no balances), with a retry action.
// - A read that failed while the Nym tunnel was being replaced (failedByReconnect: its exit stopped forwarding and a
//   new route is being set up in the page) isn't counted: the account is read again once the tunnel is back.
import type { SubWallet } from "@snap/utils/mock";

/** Failed reads in a row, with nothing known, before an account says "Unavailable" rather than "Reading…". */
export const UNAVAILABLE_AFTER = 3;
/** The wait before reading again after the 1st, 2nd... failure (a random extra of up to half is added by the caller). */
export const RETRY_AFTER_MS: readonly number[] = [4_000, 12_000, 30_000];

export type ReadView = SubWallet & {
  totalUsd: number;
  /** Nothing read yet ("Reading…"). */
  pending?: boolean;
};

/** Whether `v` holds balances that were read at some point (here, or cached on this device), not "nothing known". */
export function hasKnownBalances(v: ReadView | null | undefined): boolean {
  if (!v || v.pending) return false;
  return !(v.balancesError && v.balancesAt === undefined && v.balances.length === 0);
}

/** Whether `v` is to be shown as "Unavailable": read and failed, nothing known, and not being read again on its own. */
export const isUnavailable = (v: ReadView | null | undefined): boolean => !!v && !v.pending && !hasKnownBalances(v);

export interface Settled {
  view: ReadView;
  /** Failed reads in a row now (0 after a good one). */
  failures: number;
  /** Read again after this long (plus a random extra), or null: the background refresh and the retry action do. */
  retryInMs: number | null;
}

/**
 * One read's outcome against what was shown. `shownAt`: when the shown balances were read here (ms, 0 if never), used
 * as their `balancesAt` when they carry none. `failures`: failed reads in a row before this one. `counted: false`: a
 * failure that doesn't count (the tunnel was being replaced): the failures stay as they were, nothing known still
 * reads "Reading…", and retryInMs is null (the caller reads again once the tunnel is back).
 */
export function settleRead(shown: ReadView | null | undefined, read: ReadView, failures: number, shownAt = 0, opts: { counted?: boolean } = {}): Settled {
  if (!read.balancesError) {
    const { pending: _p, ...view } = read;
    return { view, failures: 0, retryInMs: null };
  }
  const counted = opts.counted !== false;
  const n = counted ? failures + 1 : failures;
  // Read again soon a few times; after that the background refresh (45 to 90 s) and the retry action take over.
  const retryInMs = !counted ? null : n <= RETRY_AFTER_MS.length ? RETRY_AFTER_MS[n - 1]! : null;
  // The core kept an earlier read of this session (balancesAt): it is what is known.
  if (hasKnownBalances(read)) return { view: { ...read, pending: false }, failures: n, retryInMs };
  if (shown && hasKnownBalances(shown)) {
    const balancesAt = shown.balancesAt ?? (shownAt > 0 ? shownAt : undefined);
    const view: ReadView = {
      ...shown,
      // The record's latest name and apps, with the balances known before.
      label: read.label,
      apps: read.apps,
      protocol: read.protocol,
      address: read.address,
      pending: false,
      balancesError: read.balancesError,
      ...(balancesAt !== undefined ? { balancesAt } : {}),
    };
    return { view, failures: n, retryInMs };
  }
  if (!counted || n < UNAVAILABLE_AFTER) {
    const { balancesError: _e, ...rest } = read;
    return { view: { ...rest, pending: true }, failures: n, retryInMs };
  }
  return { view: { ...read, pending: false }, failures: n, retryInMs: null };
}

/** The parts of the Nym tunnel's state (nym/tunnel.ts TunnelState) that say whether it was being replaced. */
export interface TunnelView {
  phase: string;
  reconnecting?: boolean;
  generation?: number;
}

/**
 * Whether a read that failed did so because the tunnel was being replaced: a reconnect was under way when it started
 * or when it ended, or the tunnel it started on was replaced meanwhile. Not once every attempt failed (`failed`):
 * that counts, and the network bar asks the user.
 */
export function failedByReconnect(before: TunnelView, after: TunnelView): boolean {
  if (after.phase === "failed") return false;
  if (after.reconnecting || before.reconnecting) return true;
  return (before.generation ?? 0) !== (after.generation ?? 0) && before.phase !== "idle";
}

/**
 * What Home's accounts card says about one account's balance: its value, "Reading…" (nothing known, being read),
 * "Updating…" beside a known value (being read again), "Last known" (the last read failed, the earlier value shown) or
 * "Unavailable" (failed UNAVAILABLE_AFTER times with nothing known).
 */
export type AccountStatus = "ok" | "reading" | "updating" | "last-known" | "unavailable";

export function statusOf(v: ReadView | null | undefined, o: { updating: boolean; failures: number }): AccountStatus {
  if (!v) return "reading";
  if (isUnavailable(v)) return o.updating ? "reading" : "unavailable";
  if (v.pending) return "reading";
  if (o.updating) return "updating";
  if (v.balancesError || o.failures > 0) return o.failures > 0 && o.failures < UNAVAILABLE_AFTER ? "updating" : "last-known";
  return "ok";
}
