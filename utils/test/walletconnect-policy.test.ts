import assert from "node:assert/strict";
import test from "node:test";
import { accountFor, relayAllowed, RELAY_BLOCKED, validateProposal, validateRequest, validateUri } from "../../wallet-ui/walletconnect/policy.ts";
import { NETWORK_MODES, viaFor } from "../src/routing.ts";
import type { Proposal, RequestData, Session } from "../../wallet-ui/walletconnect/types.ts";

const address = "0x" + "ab".repeat(20);
const other = "0x" + "01".repeat(20);
const origin = "https://example.org";
const verify = { validation: "VALID", origin } as const;
const chainId = "eip155:97";
const methods = ["personal_sign", "eth_signTypedData_v4", "eth_sendTransaction"];
const events = ["accountsChanged", "chainChanged"];
const ns = { chains: [chainId], methods, events };
const proposal: Proposal = { id: 1, url: origin + "/app", verify, required: { eip155: ns }, optional: {} };
const session: Session = { topic: "session", subWallet: 7, expiry: 4_000_000_000, origin, address, methods, events, verified: true };
const request: RequestData = { id: 2, topic: session.topic, chainId, method: "personal_sign", params: ["hello", address], verify };

test("pairing requires an unexpired v2 link without duplicated keys or arbitrary relay options", () => {
  const link = "wc:" + "a".repeat(64) + "@2?relay-protocol=irn&symKey=" + "b".repeat(64);
  assert.equal(validateUri(" " + link + " "), link);
  for (const bad of [link.replace("@2", "@1"), link.slice(1), link.slice(0, -1), link + "&expiryTimestamp=1", link + "&symKey=fake", link + "&relay-url=bad"]) {
    assert.throws(() => validateUri(bad), error => error instanceof Error && !error.message.includes("bbb"));
  }
});

test("required permissions are all-or-nothing and optional permissions intersect supported capabilities", () => {
  const expected = { origin, methods, events, verified: true };
  assert.deepEqual(validateProposal(proposal), expected);
  assert.deepEqual(validateProposal({ ...proposal, required: { [chainId]: { methods, events } } }), expected);
  const extra = { methods: [...methods, "eth_sign"], events: [...events, "extra"], chains: [chainId, "eip155:1"] };
  assert.deepEqual(validateProposal({ ...proposal, required: {}, optional: { eip155: extra } }), expected);
  for (const invalid of [extra, { ...ns, chains: ["eip155:1"] }, { ...ns, methods: ["eth_sign"] }, { ...ns, events: ["extra"] }]) {
    assert.throws(() => validateProposal({ ...proposal, required: { eip155: invalid } }));
  }
  assert.throws(() => validateProposal({ ...proposal, expiry: 1 }));
});

test("Verify mismatches and scams are blocked on both proposals and requests", () => {
  const unknown = { validation: "UNKNOWN" } as const;
  assert.equal(validateProposal({ ...proposal, verify: unknown }).verified, false);
  for (const bad of [{ ...verify, origin: origin + ".fake" }, { ...unknown, isScam: true }, { validation: "INVALID" }] as const) {
    assert.throws(() => validateProposal({ ...proposal, verify: bad }));
    assert.throws(() => validateRequest({ ...request, verify: bad }, session));
  }
});

test("requests must belong to the same live session, chain, method and account", () => {
  assert.deepEqual(validateRequest(request, session), { kind: "message", message: "hello" });
  for (const delta of [{ expiry: 1 }, { chainId: "eip155:56" }, { topic: "foreign" }, { params: ["hello", other] }, { params: ["hello"] }]) {
    assert.throws(() => validateRequest({ ...request, ...delta }, session));
  }
  assert.throws(() => validateRequest(request, { ...session, expiry: 1 }));
  assert.throws(() => validateRequest(request, { ...session, methods: [] }));
});

test("typed data and transactions validate their inner chain, sender and payload", () => {
  const typed = { ...request, method: "eth_signTypedData_v4" };
  const data = { types: { Note: [] }, primaryType: "Note", message: {}, domain: { chainId: 97 } };
  assert.deepEqual(validateRequest({ ...typed, params: [address, data] }, session), { kind: "typed", json: JSON.stringify(data) });
  assert.throws(() => validateRequest({ ...typed, params: [address, { ...data, domain: { chainId: 56 } }] }, session));
  assert.throws(() => validateRequest({ ...typed, params: [other, data] }, session));
  const send = { ...request, method: "eth_sendTransaction" };
  const tx = { from: address, to: other, input: "0x12", gas: "0x5208", value: "0x0", chainId: "0x61" };
  assert.deepEqual(validateRequest({ ...send, params: [tx] }, session), { kind: "send", tx: { to: other, data: "0x12", gas: "0x5208", value: "0x0" } });
  for (const delta of [{ from: other }, { to: "0x" }, { input: "0xa" }, { data: "0x34" }, { chainId: 56 }, { value: "-1" }]) {
    assert.throws(() => validateRequest({ ...send, params: [{ ...tx, ...delta }] }, session));
  }
});

test("the relay names the account: allowed only where account requests go direct (Fast) or in the offline demo", () => {
  const allowed = Object.fromEntries(NETWORK_MODES.map(mode => [mode, relayAllowed("live", viaFor(mode, "account"))]));
  assert.deepEqual(allowed, { balanced: false, maximum: false, fast: true });
  for (const route of ["direct", "nym"] as const) assert.equal(relayAllowed("demo", route), true);
  assert.match(RELAY_BLOCKED, /can't go through Nym/);
  assert.match(RELAY_BLOCKED, /Fast/);
  assert.match(RELAY_BLOCKED, /IP address/);
});

test("a new account for the app is always made, never reused; a picked account must match its signer", async () => {
  const made: string[] = [];
  const wallet = {
    async create(label: string) { made.push(label); return { index: 10 + made.length, address: "0x" + String(made.length).repeat(40) }; },
    addressOf: (index: number) => (index === 3 ? address : other),
  };
  const first = await accountFor("new", origin, wallet);
  const second = await accountFor("new", origin, wallet);
  assert.deepEqual(made, ["WC · example.org", "WC · example.org"]);
  assert.equal(first.created, true);
  assert.notEqual(first.index, second.index);
  assert.notEqual(first.address, second.address);
  assert.deepEqual(await accountFor({ index: 3, address: address.toUpperCase().replace("0X", "0x") }, origin, wallet), { index: 3, address, created: false });
  for (const bad of [{ index: 3, address: other }, { index: 4, address }, { index: -1, address }, { index: 1.5, address }, { index: 3, address: "0x12" }]) {
    await assert.rejects(accountFor(bad, origin, wallet));
  }
  assert.equal(made.length, 2);
});
