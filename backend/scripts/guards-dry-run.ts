// Dry run of the backend's request guards and the pool keeper's arithmetic, without the keeper's key, the RPC or
// a clock:
//   node scripts/guards-dry-run.ts
import assert from 'node:assert/strict';

import { RequestError } from '../src/errors.ts';
import { Gate, giveBackCount, MAX_UINT256, MAX_UINT64, parseUint, RollingBudget } from '../src/guards.ts';
import { minOutAtOracle, planRepeg, POOL_FEE, poolOut } from '../src/poolMath.ts';

const refusal = (fn: () => unknown, status: number, match?: RegExp) =>
  assert.throws(fn, (e: unknown) => e instanceof RequestError && e.status === status && (!match || match.test(e.message)));

let checks = 0;
const check = (name: string, fn: () => void) => {
  fn();
  checks++;
  console.log(`ok  ${name}`);
};

check('parses request integers, refusing junk with a 400 (not a 500)', () => {
  assert.equal(parseUint('0', 'x'), 0n);
  assert.equal(parseUint('1700000000', 'x'), 1_700_000_000n);
  assert.equal(parseUint('0xff', 'x'), 255n);
  assert.equal(parseUint(42, 'x'), 42n);
  assert.equal(parseUint(MAX_UINT256.toString(), 'x'), MAX_UINT256);
  for (const bad of ['', '-1', '1.5', '1e3', ' 1', '01', 'abc', '0x', `0x${'f'.repeat(65)}`, (MAX_UINT256 + 1n).toString(), '9'.repeat(100), 1.5, -1, 2 ** 60, NaN, null, undefined, true, {}, []]) {
    refusal(() => parseUint(bad, 'bucket'), 400, /Malformed bucket/);
  }
  assert.equal(parseUint(MAX_UINT64.toString(), 'fee', MAX_UINT64), MAX_UINT64);
  refusal(() => parseUint((MAX_UINT64 + 1n).toString(), 'fee', MAX_UINT64), 400);
});

check('per-key counts forget a key at zero, so refused requests leave nothing behind', () => {
  const m = new Map<string, number>();
  for (let i = 0; i < 1_000; i++) {
    const key = `relay:${i}`;
    m.set(key, (m.get(key) ?? 0) + 1);
    giveBackCount(m, key);
  }
  assert.equal(m.size, 0);
  m.set('a', 2);
  giveBackCount(m, 'a');
  assert.equal(m.get('a'), 1);
  giveBackCount(m, 'missing');
  assert.equal(m.has('missing'), false);
});

check('caps checks in flight; a release is idempotent', () => {
  const gate = new Gate(2);
  const a = gate.enter();
  const b = gate.enter();
  refusal(() => gate.enter(), 429, /busy/);
  a();
  a();
  assert.equal(gate.inside, 1);
  const c = gate.enter();
  refusal(() => gate.enter(), 429);
  b();
  c();
  assert.equal(gate.inside, 0);
});

check('rolling budget: spends, refuses past the limit, frees up as the window rolls', () => {
  let now = 0;
  const day = 24 * 3_600_000;
  const budget = new RollingBudget(day, 0.2, () => now);
  assert.equal(budget.room(), 0.2);
  budget.spend(0.05);
  now += 1_000;
  budget.spend(0.15);
  assert.ok(budget.room() < 1e-12);
  now = day - 1;
  assert.ok(budget.room() < 1e-12);
  now = day;
  assert.ok(Math.abs(budget.room() - 0.05) < 1e-12); // the first 0.05 rolled out; 0.15 still counts
  now = day + 1_000;
  assert.equal(budget.room(), 0.2);
  budget.spend(0);
  budget.spend(-1);
  assert.equal(budget.room(), 0.2);
});

check('re-peg: nothing to do near the oracle, or for an empty pool or a bad price', () => {
  assert.equal(planRepeg(1_000, 1, 1_005, 0.01), null);
  assert.equal(planRepeg(0, 1, 1_000, 0.01), null);
  assert.equal(planRepeg(1_000, 0, 1_000, 0.01), null);
  assert.equal(planRepeg(1_000, 1, 0, 0.01), null);
  assert.equal(planRepeg(1_000, 1, NaN, 0.01), null);
  assert.equal(planRepeg(Infinity, 1, 1_000, 0.01), null);
});

/** Runs a plan against a constant-product pool; returns what it pays and the pool price after. */
function execute(usdc: number, token: number, plan: { sellToken: boolean; amountIn: number }) {
  const out = plan.sellToken ? poolOut(plan.amountIn, token, usdc) : poolOut(plan.amountIn, usdc, token);
  const after = plan.sellToken ? (usdc - out) / (token + plan.amountIn) : (usdc + plan.amountIn) / (token - out);
  return { out, after };
}

check('re-peg: trades the pool back to the oracle, and its pay clears the oracle-price minimum', () => {
  for (const [usdc, token, oracle] of [
    [1_100_000, 1_000, 1_000], // token 10% dear: sell it
    [900_000, 1_000, 1_000], // token 10% cheap: buy it
    [50_000, 100, 600], // BNB-like, 17% cheap
    [1_000, 5, 180], // a thin pool, 11% dear
    [10_000_000, 1_000, 3_000], // 3x dear
  ] as const) {
    const plan = planRepeg(usdc, token, oracle, 0.01)!;
    assert.ok(plan, `plan for ${usdc}/${token} at ${oracle}`);
    assert.equal(plan.sellToken, usdc / token > oracle);
    const { out, after } = execute(usdc, token, plan);
    assert.ok(Math.abs(after / oracle - 1) < 5e-3, `lands within 0.5% of the oracle: ${after} vs ${oracle}`);
    const min = minOutAtOracle(plan.amountIn, plan.sellToken, oracle);
    assert.ok(out >= min, `pays ${out}, at least the minimum ${min}`);
    // A partial trade (the keeper's tBNB cap) also clears it: it stops short of the oracle, at a better price.
    const part = { ...plan, amountIn: plan.amountIn / 10 };
    assert.ok(execute(usdc, token, part).out >= minOutAtOracle(part.amountIn, part.sellToken, oracle));
  }
});

check('re-peg: a pool moved after it was read (someone re-pegged it first, or a sandwich) fails the minimum', () => {
  const oracle = 1_000;
  const plan = planRepeg(1_020_000, 1_000, oracle, 0.01)!; // 2% dear when read
  // Already back at the oracle when the swap lands: selling would push it ~2% the other way.
  const atOracle = execute(1_000_000, 1_000, plan);
  assert.ok(atOracle.out < minOutAtOracle(plan.amountIn, plan.sellToken, oracle));
  // Front-run: someone sold the token first, pushing it 5% cheap.
  const frontRun = execute(950_000, 1_052.6, plan);
  assert.ok(frontRun.out < minOutAtOracle(plan.amountIn, plan.sellToken, oracle));
  // The old amountOutMin of 0 would have taken both.
  assert.ok(atOracle.out > 0 && frontRun.out > 0);
});

check('the minimum leaves room for the pool fee and no more than the slack', () => {
  assert.ok(Math.abs(minOutAtOracle(1, true, 1_000) - 995) < 1e-9);
  assert.ok(Math.abs(minOutAtOracle(1_000, false, 1_000) - 0.995) < 1e-12);
  assert.ok(POOL_FEE < 0.005);
});

console.log(`${checks} checks passed`);
