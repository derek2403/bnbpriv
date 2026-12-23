"use client";
// Following relay transfers: private-receive payments coming into the private balance, and funds moving between the
// private balance and the accounts (the Accounts page's "Add funds" and "Move to private balance"). Live, asking the core
// for a transfer's status is also what moves it forward: relayStatus() sends the withdrawal once the bucket is
// full, holds enough people and the random wait is over. So something has to keep asking: the Private tab of the
// Receive page while it is open (every 5 s while a payment is under way), and this watcher while the wallet is
// unlocked (every 10 s while a transfer is under way, every minute otherwise), each also at the end of a random wait
// that ends sooner.
//
// Clear signing: these automatic withdrawals never open the confirmation sheet. The user confirmed the whole
// transfer when it started ("Move to private balance", funding a sub-wallet, returning funds): that sheet lists the
// withdrawal under "Then, on its own". The core marks each withdrawal as a pre-confirmed follow-up of exactly one
// step (utils/src/confirm.ts followUp), and a withdrawal can only pay the account the deposit's lock is bound to,
// this wallet's own main account or sub-wallet, so nothing new is being agreed to. Anything else still asks.
import { useEffect, useRef } from "react";
import type { RelayStatus, RelayTicket } from "@snap/utils/mock";

import { refreshAccount } from "./accountStore";
import { coreMode, getSnap } from "./snap";
import { pollEvery, startPoll, whenBalanceSettled } from "./apps/pacing";

const final = (s: RelayStatus | undefined) => s?.state === "done" || s?.state === "failed";

/** One relayStatus call at a time per ticket: callers asking while one runs share its answer. */
const inFlight = new Map<string, Promise<RelayStatus>>();
/** Finished transfers (done or failed), by wallet and ticket: they never change again, so they are not asked about. */
const finished = new Map<string, RelayStatus>();
/** Transfers seen unfinished in this session, so "newly done" means done here, not an old one read again. */
const seenOpen = new Set<string>();
const arrivals = new Set<(ticket: RelayTicket) => void>();
/** Tickets whose arrival was announced to the listeners. */
const announced = new Set<string>();
let watchers = 0;

/**
 * The status of a relay transfer, taking its next step when it is due (live). Concurrent calls for the same
 * ticket share one core call; finished transfers answer from memory.
 */
export function pollRelay(ticket: RelayTicket): Promise<RelayStatus> {
  const running = inFlight.get(ticket.id);
  if (running) return running;
  const next = (async () => {
    const snap = await getSnap();
    // Keyed by wallet too: another wallet on this device can reuse a ticket id.
    const key = `${snap.keys.address()}:${ticket.id}`;
    const known = finished.get(key);
    if (known) return known;
    const status = await snap.subWallets.relayStatus(ticket);
    if (!final(status)) seenOpen.add(key);
    else {
      finished.set(key, status);
      if (status.state === "done" && seenOpen.delete(key)) {
        announced.add(ticket.id);
        for (const listener of arrivals) listener(ticket);
      }
    }
    return status;
  })().finally(() => inFlight.delete(ticket.id));
  inFlight.set(ticket.id, next);
  return next;
}

/** Called when a transfer seen unfinished in this session reaches done. Returns the unsubscribe. */
export function onRelayArrival(listener: (ticket: RelayTicket) => void) {
  arrivals.add(listener);
  return () => void arrivals.delete(listener);
}

/** Whether a mounted watcher has already reloaded balances for this transfer's arrival. */
export const arrivalHandled = (ticketId: string) => watchers > 0 && announced.has(ticketId);

// ------------------------------------------------------------------ transfers under way (for auto-lock and switches)
//
// Each follower reports what it sees: the wallet-wide watcher below (every unfinished relay transfer), and the
// Accounts page's own transfers (AccountsPage.tsx, including deposits still being sent). Auto-lock waits while any is
// under way (Onboarding.tsx useAutoLock), and a network-mode switch waits while a deposit is being sent.

const underWayBy = new Map<string, number>();
const sendingBy = new Map<string, number>();
const transferListeners = new Set<() => void>();

/**
 * `source` sees `underWay` relay transfers not finished yet, `sending` of them still being sent (the deposit hasn't
 * gone out). A source reports 0 when it stops following.
 */
export function noteTransfers(source: string, underWay: number, sending = 0) {
  if ((underWayBy.get(source) ?? 0) === underWay && (sendingBy.get(source) ?? 0) === sending) return;
  underWayBy.set(source, underWay);
  sendingBy.set(source, sending);
  for (const l of [...transferListeners]) {
    try {
      l();
    } catch {}
  }
}
/** Relay transfers under way now (the most any follower sees: they overlap). */
export const transfersUnderWay = (): number => Math.max(0, ...underWayBy.values());
/** Transfers whose deposit is still being sent (a reload now would cut it off before it reaches the relay). */
export const transfersSending = (): number => Math.max(0, ...sendingBy.values());
export function subscribeTransfers(listener: () => void): () => void {
  transferListeners.add(listener);
  return () => void transferListeners.delete(listener);
}

/**
 * How often the wallet-wide watcher asks. A transfer waits for its batch to fill (other people's deposits, and the
 * backend's cover deposits), then for a random 5 to 20 s on testnet (snap.ts relayDelayMs), then its payout: while one
 * is under way the watcher asks every 10 s, so it lands within seconds of being due. With none, once a minute (a
 * check then reads only the list kept on this device).
 */
const EVERY_MS = 60_000;
const OPEN_EVERY_MS = 10_000;
/** The first check, a little after the balance has answered (the watcher mounts then). */
const FIRST_MS = 8_000;
/** The soonest a check goes after another: a random wait that ends sooner than EVERY_MS is checked when it ends. */
const SOONEST_MS = 3_000;
/** Demo mode: its simulated relay takes about 10 s and costs no network read, so the watcher looks often. */
const DEMO_EVERY_MS = 3_000;

/**
 * When the next check of these statuses is due: at the end of the soonest random wait if that comes before `every`
 * (a status read during that wait costs no network read, so waking for it is free), otherwise after `every`.
 */
export function nextRelayCheck(statuses: readonly (RelayStatus | null | undefined)[], every: number, now = Date.now()): number {
  let next = every;
  for (const s of statuses) {
    if (s?.state === "waiting-delay" && s.readyAt) next = Math.min(next, s.readyAt - now + 1_000);
  }
  return Math.max(SOONEST_MS, next);
}

/**
 * Follows every unfinished relay transfer until it finishes (live: receive sweeps and account transfers; demo mode:
 * account transfers), and when one arrives reads that account again (accountStore.ts) and calls `onDone` (the
 * balances moved). Through apps/pacing.ts startPoll: live every 10 s while a transfer is under way and once a minute
 * otherwise (doubled in the extension), sooner at the end of a random wait, one check at a time, none while the page
 * is hidden. With no transfer under way, a check reads only
 * the list kept on this device (no network).
 */
export function useRelayWatcher(onDone?: () => void) {
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  });
  useEffect(() => {
    const live = coreMode() === "live";
    watchers++;
    let stopped = false;
    let first = true;
    let seen: RelayStatus[] = [];
    /** Transfers under way at the last check: the next one comes sooner while there are any. */
    let underWay = 0;
    const off = onRelayArrival((t) => {
      if (t.subWallet !== undefined) void refreshAccount(t.subWallet);
      done.current?.();
    });
    async function tick() {
      first = false;
      seen = [];
      try {
        const snap = await getSnap();
        if (!snap.keys.isUnlocked()) return;
        const owner = snap.keys.address();
        const open = (await snap.subWallets.transfers()).filter(
          (t) => (live || t.subWallet !== undefined) && !finished.has(`${owner}:${t.id}`),
        );
        underWay = open.length;
        noteTransfers("watcher", underWay);
        // One at a time: each is a few reads through the mixnet, and the rest of the wallet shares it.
        for (const t of open) {
          if (stopped) break;
          const s = await pollRelay(t).catch(() => null);
          if (s) seen.push(s);
        }
        // Those that finished on this check no longer hold auto-lock back.
        if (!stopped) noteTransfers("watcher", open.filter((t) => !finished.has(`${owner}:${t.id}`)).length);
      } catch {
        // Locked or offline: the next tick tries again.
      }
    }
    // The first check waits a little: unlocking is busy decrypting balances.
    const stop = startPoll(tick, () => (!live ? DEMO_EVERY_MS : first ? FIRST_MS : nextRelayCheck(seen, pollEvery(underWay > 0 ? OPEN_EVERY_MS : EVERY_MS))), {
      immediate: false,
      after: whenBalanceSettled(),
    });
    return () => {
      stopped = true;
      watchers--;
      noteTransfers("watcher", 0);
      off();
      stop();
    };
  }, []);
}
