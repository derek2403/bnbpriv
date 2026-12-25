import { test } from "node:test";
import assert from "node:assert/strict";
import { manifest, route, listTools, lookup } from "./registry.mjs";
import { enter, emptyBook, settle } from "./book.ts";

test("compact discovery and per-tool cache validation", () => {
  assert.deepEqual(
    listTools(false).map((x) => x.name),
    ["snap_find", "snap_call"],
  );
  assert.deepEqual(route("snap_find").discovery, manifest);
  assert.deepEqual(route("snap_find", { hash: manifest.hash }).discovery, { unchanged: true });
  const [found] = route("snap_find", { query: "do I have enough funds" }).discovery;
  assert.equal(found.name, "check_funds");
  assert.deepEqual(route("snap_find", { query: "check_funds", hash: found.hash }).discovery, [
    { name: found.name, unchanged: true },
  ]);
  assert.deepEqual(lookup("__proto__"), []);
  assert.deepEqual(
    lookup("get_job_status").map((e) => e.name),
    ["get_job_status"],
  );
  assert.equal(lookup("swap").length, 2);
});
test("only supported tool inputs pass the router", () => {
  for (const amount of ["0", "0.000000", "20.000001", "1e2", "1.1234567", -1, 3, null, "", {}, true])
    assert.throws(() => route("snap_call", { tool: "quote_swap", args: { amount } }));
  for (const amount of ["0.000001", "20.0", "10.5", "1", "20"])
    assert.equal(route("snap_call", { tool: "quote_swap", args: { amount } }).args.amount, amount);
  assert.throws(() => route("snap_call", { tool: "sign", args: {} }));
  assert.throws(() => route("snap_call", { tool: "prepare_swap", args: { amount: "4" } }));
  assert.throws(() => route("snap_call", { tool: "check_funds", args: { amount: "4", account: 2 } }));
  assert.throws(() => route("snap_call", { tool: "snap_call", args: {} }));
  assert.deepEqual(route("read_memory", {}, true), { name: "read_memory", args: {} });
});
const quote = () => ({ amount: "20", impact: 1, at: Date.now(), output: "0.01" });
test("rotation cannot reset the loss or spend thresholds", () => {
  const first = enter(emptyBook, quote());
  assert.throws(() => enter(first, quote()));
  const second = settle(first, 14000000);
  const third = settle(enter(second, quote()), 16000000);
  assert.equal(third.cycle, 3);
  assert.equal(third.pnl, -10000000);
  assert.throws(() => enter(third, quote()), /loss/);
  let wins = emptyBook;
  for (let i = 0; i < 3; i++) wins = settle(enter(wins, quote()), 21000000);
  assert.throws(() => enter(wins, quote()), /budget/);
  assert.throws(() => enter(emptyBook, { ...quote(), impact: 3 }));
  assert.throws(() => enter(emptyBook, { ...quote(), at: 0 }));
});
