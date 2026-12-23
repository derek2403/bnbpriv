// What an account shows after a balance read (wallet-ui/accountReads.ts, used by accountStore.ts for every screen
// that lists accounts). The bug: one failed read (a Nym tunnel still connecting) replaced what was known with nothing,
// so Home said "Unavailable" for every account at once, with $0.00 as their total, and nothing read them again for a
// minute or more. Now a failure keeps the balances known before, says "Reading…" while nothing is known, reads again
// soon, and says "Unavailable" only after repeated failures.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { failedByReconnect, hasKnownBalances, isUnavailable, RETRY_AFTER_MS, settleRead, statusOf, UNAVAILABLE_AFTER, type ReadView } from '../../wallet-ui/accountReads.ts';

const ADDRESS = '0x00000000000000000000000000000000000000a1' as const;
const usdc = (n: number) => ({ asset: 'USDC' as const, amount: BigInt(n * 1e6), usd: n });

const read = (n: number, label = 'PancakeSwap 1'): ReadView => ({ index: 0, label, address: ADDRESS, apps: ['pancakeswap'], createdAt: 1, balances: [usdc(n)], gas: 0n, totalUsd: n });
/** A failed read as the core returns it with nothing from earlier in this session: no balances, balancesError. */
const failed = (label = 'PancakeSwap 1'): ReadView => ({ index: 0, label, address: ADDRESS, apps: ['pancakeswap'], createdAt: 1, balances: [], gas: 0n, totalUsd: 0, balancesError: "This account's balances took too long to read" });

void describe('an account after a balance read', () => {
  void it('a good read replaces what was shown and clears the failures', () => {
    const s = settleRead(failed(), read(12), 2);
    assert.equal(s.failures, 0);
    assert.equal(s.retryInMs, null);
    assert.equal(s.view.totalUsd, 12);
    assert.equal(s.view.pending, undefined);
    assert.equal(statusOf(s.view, { updating: false, failures: 0 }), 'ok');
  });

  void it('a failed read keeps the balances known before, marked as last known, and reads again soon', () => {
    const shown = read(50);
    const s = settleRead(shown, failed('Renamed'), 0, 1_000);
    assert.equal(s.view.totalUsd, 50, 'the $50 last read stays: never "Unavailable" or $0.00 for one failed read');
    assert.deepEqual(s.view.balances, shown.balances);
    assert.equal(s.view.label, 'Renamed', 'the name is the latest');
    assert.equal(s.view.balancesAt, 1_000, 'marked with when it was read');
    assert.ok(s.view.balancesError);
    assert.ok(hasKnownBalances(s.view));
    assert.equal(isUnavailable(s.view), false);
    assert.equal(s.retryInMs, RETRY_AFTER_MS[0]);
    assert.equal(statusOf(s.view, { updating: true, failures: s.failures }), 'updating');
  });

  void it('balances cached on this device (balancesAt) count as known too', () => {
    const cached: ReadView = { ...read(7), balancesAt: 500 };
    const s = settleRead(cached, failed(), 0, 0);
    assert.equal(s.view.totalUsd, 7);
    assert.equal(s.view.balancesAt, 500);
  });

  void it('with nothing known, it says "Reading…" until several reads in a row failed, then "Unavailable"', () => {
    let shown: ReadView | null = null;
    let failures = 0;
    const seen: string[] = [];
    for (let i = 0; i < UNAVAILABLE_AFTER; i++) {
      const s = settleRead(shown, failed(), failures, 0);
      shown = s.view;
      failures = s.failures;
      seen.push(statusOf(shown, { updating: false, failures }));
      if (i < UNAVAILABLE_AFTER - 1) {
        assert.equal(shown.pending, true, `failure ${i + 1}: still reading, not "Unavailable"`);
        assert.equal(shown.balancesError, undefined);
        assert.equal(s.retryInMs, RETRY_AFTER_MS[i], `failure ${i + 1}: read again soon`);
      }
    }
    assert.deepEqual(seen, [...Array(UNAVAILABLE_AFTER - 1).fill('reading'), 'unavailable']);
    assert.equal(isUnavailable(shown), true);
    assert.ok(shown!.balancesError);
    // While Retry reads it again, it says so.
    assert.equal(statusOf(shown, { updating: true, failures }), 'reading');
  });

  void it('the first failure of an account never read is not "Unavailable" (the bug)', () => {
    const s = settleRead(null, failed(), 0, 0);
    assert.notEqual(statusOf(s.view, { updating: false, failures: s.failures }), 'unavailable');
    assert.ok(s.retryInMs !== null && s.retryInMs > 0, 'and it is read again on its own');
  });

  void it('after repeated failures with a known value it shows "Last known", not "Unavailable"', () => {
    let shown: ReadView = read(30);
    let failures = 0;
    for (let i = 0; i < UNAVAILABLE_AFTER + 1; i++) {
      const s = settleRead(shown, failed(), failures, 2_000);
      shown = s.view;
      failures = s.failures;
    }
    assert.equal(shown.totalUsd, 30);
    assert.equal(statusOf(shown, { updating: false, failures }), 'last-known');
  });

  void it('a read that failed while the tunnel was being replaced is not counted, and is read again once it is back', () => {
    // Nothing known, two failures already: a third counted one would say "Unavailable".
    const s = settleRead(null, failed(), UNAVAILABLE_AFTER - 1, 0, { counted: false });
    assert.equal(s.failures, UNAVAILABLE_AFTER - 1, 'the count stays');
    assert.equal(s.retryInMs, null, 'no timer: the caller reads again when the tunnel is back');
    assert.equal(s.view.pending, true, 'still "Reading…"');
    assert.notEqual(statusOf(s.view, { updating: true, failures: s.failures }), 'unavailable');
    // With a known value, it stays shown.
    const kept = settleRead(read(40), failed(), 0, 1_000, { counted: false });
    assert.equal(kept.view.totalUsd, 40);
    assert.equal(kept.failures, 0);
  });

  void it('failedByReconnect: a reconnect under way, or a tunnel replaced during the read; never once every attempt failed', () => {
    const ready1 = { phase: 'ready', generation: 1 };
    assert.equal(failedByReconnect(ready1, { phase: 'connecting', reconnecting: true, generation: 1 }), true, 'the exit died during the read');
    assert.equal(failedByReconnect(ready1, { phase: 'ready', generation: 2 }), true, 'replaced during the read');
    assert.equal(failedByReconnect({ phase: 'probing', reconnecting: true, generation: 2 }, { phase: 'ready', generation: 2 }), true, 'started while reconnecting');
    assert.equal(failedByReconnect(ready1, ready1), false, 'the same working tunnel: a real failure, counted');
    assert.equal(failedByReconnect({ phase: 'idle' }, { phase: 'ready', generation: 1 }), false, 'the first connection is not a reconnect');
    assert.equal(failedByReconnect(ready1, { phase: 'failed', generation: 3 }), false, 'every attempt failed: counted, the bar asks');
  });
});
