// Liveness of the main loop. A job that hangs (an RPC call that never answers, say) would stall every job
// behind it while the API kept answering. The watchdog exits the process instead, and Docker's restart policy
// starts a fresh one; /health reports the same staleness.
import { log } from './tx.ts';

/** A main loop that hasn't completed a round for this long counts as stuck. */
export const STALE_MS = Number(process.env.STALE_MS || 300_000);

let lastRound = Date.now();

/** Called by the main loop after every completed round. */
export const roundDone = () => {
  lastRound = Date.now();
};

/** Milliseconds since the main loop last completed a round (or since the backend started). */
export const roundAge = () => Date.now() - lastRound;

/** Exits (code 1) once the main loop has been stuck for STALE_MS. */
export function startWatchdog() {
  const timer = setInterval(() => {
    if (roundAge() <= STALE_MS) return;
    log(`main loop stuck: no round completed in ${Math.round(roundAge() / 1000)} s; exiting so the backend restarts`);
    process.exit(1);
  }, 15_000);
  // Never keeps the process alive by itself (a clean shutdown ends the loop and should exit).
  timer.unref();
}
