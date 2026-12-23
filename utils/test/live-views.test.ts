// Accountant read access, sub-wallet approvals and the public view, against a fake chain: what each sends and
// reads, without the network or any key but the public Hardhat test phrase.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decodeFunctionData, encodeAbiParameters, getAddress, keccak256, maxUint256, toHex, type Log } from 'viem';
import { bscTestnet as fhevmBscTestnet } from '@fhevm/sdk/chains';

import type { Address, Hex } from '../src/api.ts';
import { ASSETS, CONTRACTS, ZAMA_ACL } from '../src/chain.ts';
import { createKeys, memoryStore } from '../src/keys.ts';
import { aclAbi, checkGrant, createAccess, grantCalls, grantState, revokeCalls, tokenContracts } from '../src/live/access.ts';
import { activityRows, decryptAmounts, type IndexedTransfer } from '../src/live/activity.ts';
import { approvalChecks, createApprovals, knownSpenders, toApprovals } from '../src/live/approvals.ts';
import type { LiveModuleDeps } from '../src/live/deps.ts';
import { createPublicView, shieldAmountFrom } from '../src/live/publicView.ts';
import { createRecords } from '../src/live/records.ts';
import { createRequests, type RequestsDeps } from '../src/live/requests.ts';
import { createGate } from '../src/confirm.ts';

const PHRASE = 'test test test test test test test test test test test junk';
const VIEWER = getAddress('0x1111111111111111111111111111111111111111');
const OWNER = getAddress('0x2222222222222222222222222222222222222222');
const handle = (n: number) => toHex(n, { size: 32 });

async function setup() {
  const keys = createKeys(memoryStore());
  await keys.restore(PHRASE, 'pass1234');
  const session = () => keys.session();
  const records = createRecords(memoryStore(), session);
  const sent: { from: Address; address: Address; functionName: string; args?: readonly unknown[] }[] = [];
  const chain = {
    expiry: new Map<string, bigint>(),
    balances: new Map<string, Hex>(),
    allowances: new Map<string, bigint>(),
    operators: new Set<string>(),
    native: new Map<string, bigint>(),
    receipts: new Map<Hex, { logs: Log[] }>(),
  };
  const key = (...parts: string[]) => parts.map((p) => p.toLowerCase()).join(':');
  const read = (c: { address: Address; functionName: string; args?: readonly unknown[] }): unknown => {
    const a = (c.args ?? []) as string[];
    switch (c.functionName) {
      case 'getUserDecryptionDelegationExpirationDate':
        assert.equal(c.address, ZAMA_ACL);
        return chain.expiry.get(key(a[0]!, a[1]!, a[2]!)) ?? 0n;
      case 'confidentialBalanceOf':
        return chain.balances.get(key(c.address, a[0]!)) ?? handle(0);
      case 'allowance':
        return chain.allowances.get(key(c.address, a[0]!, a[1]!)) ?? 0n;
      case 'isOperator':
        return chain.operators.has(key(c.address, a[0]!, a[1]!));
      case 'balanceOf':
        return 0n;
      default:
        throw new Error(`unexpected read ${c.functionName}`);
    }
  };
  const publicClient = {
    readContract: async (c: never) => read(c),
    // As viem: plain results with allowFailure false, { status, result } otherwise.
    multicall: async ({ contracts, allowFailure = true }: { contracts: never[]; allowFailure?: boolean }) =>
      contracts.map((c) => (allowFailure ? { status: 'success', result: read(c) } : read(c))),
    getBalance: async ({ address }: { address: Address }) => chain.native.get(address.toLowerCase()) ?? 0n,
    getGasPrice: async () => 100_000_000n,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const r = chain.receipts.get(hash);
      if (!r) throw new Error('no receipt');
      return r;
    },
  };
  const decrypted: { owner: Address; contracts: Address[]; contract: Address; handles: Hex[] }[] = [];
  const zama = {
    decryptAs: async (_account: unknown, owner: Address, contracts: Address[], contract: Address, handles: Hex[]) => {
      decrypted.push({ owner, contracts, contract, handles });
      return handles.map((h) => BigInt(h));
    },
    // As the real one: zero handles are 0 without a request; the rest go out per contract here.
    decryptManyAs: async (_account: unknown, owner: Address, contracts: Address[], items: { contract: Address; handle: Hex }[]) => {
      for (const { contract, handle: h } of items) if (BigInt(h) !== 0n) decrypted.push({ owner, contracts, contract, handles: [h] });
      return items.map((i) => BigInt(i.handle));
    },
    decryptPublicMany: async (handles: Hex[]) => handles.map((h) => BigInt(h) * 10n),
  };
  let activity: IndexedTransfer[] = [];
  /** The backend's activity index, per route class: which route each list was read on is kept in `routes`. */
  const routes: { route: string; url: string }[] = [];
  const activityFetch = (route: string) =>
    (async (url: string) => {
      assert.match(url, /^https:\/\/backend\.test\/activity\/0x[0-9a-fA-F]{40}\?limit=\d+$/);
      routes.push({ route, url });
      return new Response(JSON.stringify({ items: activity }));
    }) as unknown as typeof fetch;
  const deps = {
    publicClient,
    soloClient: publicClient,
    zama,
    records,
    session,
    backendUrl: 'https://backend.test',
    fetch: activityFetch('main'),
    accountFetch: activityFetch('account'),
    publicFetch: activityFetch('public'),
    write: async (account: { address: Address }, call: { address: Address; functionName: string; args?: readonly unknown[] }, _opts: unknown, onSent?: (h: Hex) => unknown) => {
      sent.push({ from: account.address, ...call });
      const hash = keccak256(toHex(sent.length));
      await onSent?.(hash);
      return { hash };
    },
    ready: async () => {},
  } as unknown as LiveModuleDeps;
  return { keys, session, records, chain, key, deps, sent, decrypted, routes, setActivity: (a: IndexedTransfer[]) => (activity = a) };
}

void describe('accountant read access', () => {
  void it('matches the ACL address in Zama SDK', () => {
    assert.equal(ZAMA_ACL, getAddress(fhevmBscTestnet.fhevm.contracts.acl.address));
  });

  void it('checks a grant before sending anything', () => {
    assert.throws(() => checkGrant(OWNER, 'nope', 30), /valid address/);
    assert.throws(() => checkGrant(OWNER, OWNER.toLowerCase(), 30), /own account/);
    assert.throws(() => checkGrant(OWNER, ASSETS.USDC.confidential, 30), /token contract/);
    assert.throws(() => checkGrant(OWNER, VIEWER, 0), /whole days/);
    assert.throws(() => checkGrant(OWNER, VIEWER, 1.5), /whole days/);
    assert.throws(() => checkGrant(OWNER, VIEWER, 400), /at most a year/);
    assert.equal(checkGrant(OWNER, VIEWER.toLowerCase(), 30), VIEWER);
  });

  void it('builds one call per token, and revokes only what was given', () => {
    const calls = grantCalls(VIEWER, 1234n);
    assert.equal(calls.length, Object.keys(ASSETS).length);
    const decoded = calls.map((c) => decodeFunctionData({ abi: aclAbi, data: c }));
    assert.deepEqual(decoded.map((d) => d.functionName), Array(calls.length).fill('delegateForUserDecryption'));
    assert.deepEqual(decoded.map((d) => d.args![1]), tokenContracts());
    const revokes = revokeCalls(VIEWER, [
      { token: tokenContracts()[0]!, expiry: 5n },
      { token: tokenContracts()[1]!, expiry: 0n },
    ]);
    assert.equal(revokes.length, 1);
    assert.equal(decodeFunctionData({ abi: aclAbi, data: revokes[0]! }).functionName, 'revokeDelegationForUserDecryption');
  });

  void it('counts a grant as active only while every token is covered, until the earliest end', () => {
    assert.deepEqual(grantState([2000n, 1500n, 1800n], 1000), { until: 1_500_000 });
    assert.equal(grantState([2000n, 0n], 1000), null, 'one token revoked');
    assert.equal(grantState([2000n, 900n], 1000), null, 'one token expired');
    assert.equal(grantState([], 1000), null);
  });

  void it('grants in one ACL multicall, lists from the chain, and revokes', async () => {
    const t = await setup();
    const access = createAccess({ ...t.deps, prices: async () => ({ USDC: 1, BNB: 600, NVDA: 100, TSLA: 200 }) });
    const main = t.session().main.address;
    const granted = await access.grant(VIEWER.toLowerCase() as Address, 30, 'Accountant');
    assert.equal(t.sent.length, 1);
    const tx = t.sent[0]!;
    assert.equal(tx.from, main);
    assert.equal(tx.address, ZAMA_ACL);
    assert.equal(tx.functionName, 'multicall');
    const inner = (tx.args![0] as Hex[]).map((c) => decodeFunctionData({ abi: aclAbi, data: c }).args!);
    const until = inner[0]![2] as bigint;
    const days = (Number(until) - Date.now() / 1000) / 86_400;
    assert.ok(days > 29.99 && days <= 30, `about 30 days (${days})`);
    for (const [i, args] of inner.entries()) assert.deepEqual(args, [VIEWER, tokenContracts()[i], until]);

    // Nothing on-chain yet: the list shows nothing, whatever the local record says.
    assert.deepEqual(await access.list(), []);
    for (const token of tokenContracts()) t.chain.expiry.set(t.key(main, VIEWER, token), until);
    // Listed with the grant's transaction, for its BscScan link.
    assert.deepEqual(await access.list(), [{ viewer: VIEWER, label: 'Accountant', until: Number(until) * 1000, hash: granted.hash }]);
    // Access still there for some tokens stays listed, so it can be ended.
    t.chain.expiry.set(t.key(main, VIEWER, tokenContracts()[0]!), 0n);
    assert.deepEqual(await access.list(), [{ viewer: VIEWER, label: 'Accountant', until: Number(until) * 1000, hash: granted.hash }]);
    t.chain.expiry.set(t.key(main, VIEWER, tokenContracts()[0]!), until);

    await access.revoke(VIEWER);
    const revoke = t.sent[1]!;
    assert.equal(revoke.functionName, 'multicall');
    assert.equal((revoke.args![0] as Hex[]).length, tokenContracts().length);
    for (const token of tokenContracts()) t.chain.expiry.set(t.key(main, VIEWER, token), 0n);
    assert.deepEqual(await access.list(), []);
    await assert.rejects(access.revoke(VIEWER), /no read access to end/);
    assert.equal(t.sent.length, 2, 'nothing sent when there is nothing to revoke');
  });

  void it('reads a shared account with a delegated permit for the shared tokens only', async () => {
    const t = await setup();
    const access = createAccess({ ...t.deps, prices: async () => ({ USDC: 1, BNB: 600, NVDA: 100, TSLA: 200 }) });
    const me = t.session().main.address;
    await assert.rejects(access.readAs(me), /own account/);
    await assert.rejects(access.readAs(OWNER), /hasn't given your address read access/);

    const later = BigInt(Math.floor(Date.now() / 1000) + 86_400);
    const [cUsdc, cBnb] = [getAddress(ASSETS.USDC.confidential), getAddress(ASSETS.BNB.confidential)];
    t.chain.expiry.set(t.key(OWNER, me, cUsdc), later);
    t.chain.expiry.set(t.key(OWNER, me, cBnb), later + 10n);
    t.chain.balances.set(t.key(cUsdc, OWNER), handle(25_000_000));
    t.setActivity([
      { hash: handle(1), at: 1, token: 'USDC', tokenAddress: cUsdc, from: OWNER, to: VIEWER, amountHandle: handle(7_000_000), kind: 'send' },
      { hash: handle(2), at: 2, token: 'NVDA', tokenAddress: getAddress(ASSETS.NVDA.confidential), from: VIEWER, to: OWNER, amountHandle: handle(9), kind: 'receive' },
    ]);
    const view = await access.readAs(OWNER.toLowerCase() as Address);
    assert.equal(view.owner, OWNER);
    assert.equal(view.until, Number(later) * 1000);
    assert.deepEqual(view.balances.map((b) => [b.asset, b.amount]), [['USDC', 25_000_000n], ['BNB', 0n]]);
    assert.equal(view.balances[0]!.usd, 25);
    assert.deepEqual(view.transactions.map((r) => r.amount), [7_000_000n, null], 'NVDA was not shared');
    for (const d of t.decrypted) {
      assert.equal(d.owner, OWNER);
      assert.deepEqual(d.contracts, [cUsdc, cBnb]);
    }
    assert.ok(!t.decrypted.some((d) => d.handles.includes(handle(0))), 'an empty balance is not sent for decryption');
  });
});

void describe('sub-wallet approvals', () => {
  void it('checks every known spender on every token, never a token against itself', () => {
    const spenders = knownSpenders();
    assert.ok(spenders.some((s) => s.address === getAddress(CONTRACTS.pancakeRouter)));
    assert.equal(new Set(spenders.map((s) => s.address)).size, spenders.length, 'no duplicates');
    const checks = approvalChecks();
    assert.ok(!checks.some((c) => c.token === c.spender));
    assert.ok(checks.some((c) => c.kind === 'operator'));
  });

  void it('reads allowances and operators, and labels unlimited ones', () => {
    const checks = approvalChecks().slice(0, 3);
    const list = toApprovals(checks, [
      { status: 'success', result: checks[0]!.kind === 'erc20' ? maxUint256 : true },
      { status: 'failure' },
      { status: 'success', result: checks[2]!.kind === 'erc20' ? 5n : false },
    ]);
    assert.equal(list[0]!.allowance, null);
    if (checks[2]!.kind === 'erc20') assert.equal(list[1]!.allowance, 5n);
  });

  void it('lists a sub-wallet approval and revokes it from the account as a sponsored batch, with no BNB', async () => {
    const HASH0 = `0x${'01'.repeat(32)}` as Hex;
    const t = await setup();
    await t.records.save('subwallets', [{ index: 0, label: 'Pancake 1', createdAt: 1 }]);
    const sub = t.session().subWallet(0).address;
    const usdc = getAddress(ASSETS.USDC.underlying);
    const cUsdc = getAddress(ASSETS.USDC.confidential);
    const relay = knownSpenders().find((s) => s.name.startsWith('SNAP! relay'))!.address;
    t.chain.allowances.set(t.key(usdc, sub, cUsdc), maxUint256);
    t.chain.allowances.set(t.key(usdc, sub, CONTRACTS.pancakeRouter), 12_000_000n);
    t.chain.operators.add(t.key(cUsdc, sub, relay));
    const api = createApprovals({ ...t.deps, known: async () => [0] });

    await assert.rejects(api.approvals(3), /No account 3/);
    const list = await api.approvals(0);
    assert.deepEqual(
      list.map((a) => [a.tokenSymbol, a.spenderName, a.allowance]),
      [
        ['USDC', 'PancakeSwap router', 12_000_000n],
        ['USDC', 'USDC shielding', null],
        ['Private USDC', 'SNAP! relay (USDC)', null],
      ],
    );

    // With no BNB at all: each revoke is one sponsored batch from the account (no BNB checks any more).
    const batches: { from: Address; calls: { address: Address; functionName: string; args?: readonly unknown[] }[] }[] = [];
    const sponsored = createApprovals({
      ...t.deps,
      known: async () => [0],
      sendCalls: async (a: { address: Address }, calls: never[]) => (batches.push({ from: a.address, calls }), { hash: HASH0, hashes: [HASH0] }),
    } as never);
    await sponsored.revokeApproval(0, usdc, CONTRACTS.pancakeRouter);
    await sponsored.revokeApproval(0, cUsdc, relay);
    assert.deepEqual(
      batches.map((b) => [b.from, b.calls.length, b.calls[0]!.address, b.calls[0]!.functionName]),
      [[sub, 1, usdc, 'approve'], [sub, 1, cUsdc, 'setOperator']],
    );
    assert.equal(t.sent.length, 0);
    // Without the sponsor (hand-made deps): write(), which hands an account's call to sendCalls in the core.
    await api.revokeApproval(0, usdc, CONTRACTS.pancakeRouter);
    await api.revokeApproval(0, cUsdc, relay);
    assert.deepEqual(
      t.sent.map((s) => [s.from, s.address, s.functionName, s.args]),
      [
        [sub, usdc, 'approve', [getAddress(CONTRACTS.pancakeRouter), 0n]],
        [sub, cUsdc, 'setOperator', [relay, 0]],
      ],
    );
  });
});

void describe('public view', () => {
  void it('reads the public amount of a shield from its receipt', () => {
    const a = ASSETS.BNB;
    const transfer = (token: Address, to: Address, value: bigint): Log =>
      ({
        address: token,
        topics: [
          keccak256(toHex('Transfer(address,address,uint256)')),
          encodeAbiParameters([{ type: 'address' }], [OWNER]),
          encodeAbiParameters([{ type: 'address' }], [to]),
        ],
        data: encodeAbiParameters([{ type: 'uint256' }], [value]),
      }) as unknown as Log;
    assert.equal(shieldAmountFrom([transfer(a.underlying, a.confidential, 2n * 10n ** 18n)], 'BNB'), 2_000_000n);
    assert.equal(shieldAmountFrom([transfer(a.underlying, VIEWER, 5n)], 'BNB'), null, 'not into the shielding contract');
    assert.equal(shieldAmountFrom([], 'BNB'), null);
  });

  void it('shows held tokens, public balances and transfers with only public amounts', async () => {
    const t = await setup();
    const cUsdc = getAddress(ASSETS.USDC.confidential);
    t.chain.balances.set(t.key(cUsdc, OWNER), handle(77));
    const shieldTx = handle(10);
    t.chain.receipts.set(shieldTx, {
      logs: [
        {
          address: ASSETS.USDC.underlying,
          topics: [
            keccak256(toHex('Transfer(address,address,uint256)')),
            encodeAbiParameters([{ type: 'address' }], [OWNER]),
            encodeAbiParameters([{ type: 'address' }], [cUsdc]),
          ],
          data: encodeAbiParameters([{ type: 'uint256' }], [5_000_000n]),
        } as unknown as Log,
      ],
    });
    const zero = getAddress('0x0000000000000000000000000000000000000000');
    t.setActivity([
      { hash: handle(11), at: 3, token: 'USDC', tokenAddress: cUsdc, from: OWNER, to: VIEWER, amountHandle: handle(1), kind: 'send' },
      { hash: handle(12), at: 2, token: 'USDC', tokenAddress: cUsdc, from: OWNER, to: zero, amountHandle: handle(3), kind: 'unshield' },
      { hash: shieldTx, at: 1, token: 'USDC', tokenAddress: cUsdc, from: zero, to: OWNER, amountHandle: handle(2), kind: 'shield' },
    ]);
    const publicView = createPublicView({
      ...t.deps,
      publicBalances: async () => [
        { asset: 'USDC', amount: 0n, usd: 0 },
        { asset: 'BNB', amount: 5n, usd: 1 },
      ],
    });
    const view = await publicView(OWNER.toLowerCase() as Address);
    assert.equal(view.address, OWNER);
    assert.deepEqual(view.confidentialTokens, ['USDC']);
    assert.deepEqual(view.publicBalances.map((b) => b.asset), ['BNB']);
    assert.deepEqual(
      view.transactions.map((r) => [r.kind, r.amount, r.counterparty]),
      [
        ['send', null, VIEWER],
        ['unshield', 30n, zero],
        ['shield', 5_000_000n, zero],
      ],
    );
    await assert.rejects(publicView('0x123' as Address), /valid address/);
    // Routes (routing.ts): any address but the main account (it may be one of the user's accounts) is read on the
    // account route; the main account's own view on the main route.
    assert.deepEqual(t.routes.map((r) => r.route), ['account']);
    await publicView(t.session().main.address);
    assert.deepEqual(t.routes.map((r) => r.route), ['account', 'main']);
  });

  void it('keeps the zero returns visible to strangers, and drops them for someone who can read them', () => {
    const items: IndexedTransfer[] = [
      { hash: handle(1), at: 1, token: 'USDC', tokenAddress: ASSETS.USDC.confidential, from: VIEWER, to: OWNER, amountHandle: handle(5), kind: 'swap' },
    ];
    const amounts = new Map<Hex, bigint | null>([[handle(5), 0n]]);
    assert.equal(activityRows(items, OWNER, amounts, true).length, 0);
    assert.equal(activityRows(items, OWNER, new Map(), false).length, 1);
  });

  void it('leaves a token hidden when its decryption fails', async () => {
    const items: IndexedTransfer[] = [
      { hash: handle(1), at: 1, token: 'USDC', tokenAddress: ASSETS.USDC.confidential, from: VIEWER, to: OWNER, amountHandle: handle(5), kind: 'receive' },
      { hash: handle(2), at: 1, token: 'BNB', tokenAddress: ASSETS.BNB.confidential, from: VIEWER, to: OWNER, amountHandle: handle(6), kind: 'receive' },
    ];
    const amounts = await decryptAmounts(items, async (token, handles) => {
      if (token === ASSETS.BNB.confidential) throw new Error('not allowed');
      return handles.map(() => 42n);
    });
    assert.equal(amounts.get(handle(5)), 42n);
    assert.equal(amounts.get(handle(6)), null);
  });
});

void describe('payment links', () => {
  const PAYEE = getAddress('0x3333333333333333333333333333333333333333');
  const ID = handle(77);
  const linkFor = (body: object) =>
    `snap:pay?r=${btoa(JSON.stringify(body)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;

  async function withRequest(onChain: { payee: Address; token: Address }) {
    const s = await setup();
    const deps = {
      ...s.deps,
      publicClient: { ...s.deps.publicClient, readContract: async () => onChain },
      gate: createGate({ accountOf: async (a) => ({ kind: 'main', address: a.address }) }),
      zama: { encrypt: async () => ({ handles: [handle(1)], inputProof: '0x' as Hex }) },
      send: async () => ({ hash: handle(0) }),
    } as unknown as RequestsDeps;
    return { ...s, payments: createRequests(deps).payments };
  }

  it('pays only when the link matches the request on-chain (payee and token)', async () => {
    const link = linkFor({ v: 1, id: ID, asset: 'USDC', amount: '5000000', payee: PAYEE, p: false });

    const forgedPayee = await withRequest({ payee: OWNER, token: getAddress(ASSETS.USDC.confidential) });
    await forgedPayee.payments.parseRequestLink(link);
    await assert.rejects(forgedPayee.payments.payRequest(ID, 5_000_000n), /doesn't match/);
    assert.equal(forgedPayee.sent.length, 0);

    const forgedToken = await withRequest({ payee: PAYEE, token: getAddress(ASSETS.BNB.confidential) });
    await forgedToken.payments.parseRequestLink(link);
    await assert.rejects(forgedToken.payments.payRequest(ID, 5_000_000n), /doesn't match/);
    assert.equal(forgedToken.sent.length, 0);

    const real = await withRequest({ payee: PAYEE, token: getAddress(ASSETS.USDC.confidential) });
    await assert.rejects(real.payments.payRequest(ID, 5_000_000n), /Open the payment link first/);
    await real.payments.parseRequestLink(link);
    await real.payments.payRequest(ID, 5_000_000n);
    assert.equal(real.sent.length, 1);
    assert.equal(real.sent[0]!.address, getAddress(ASSETS.USDC.confidential));
  });

  it('refuses a link whose note or private flag has the wrong type', async () => {
    const { payments } = await withRequest({ payee: PAYEE, token: getAddress(ASSETS.USDC.confidential) });
    const base = { v: 1, id: ID, asset: 'USDC', amount: '1', payee: PAYEE, p: false };
    await assert.rejects(payments.parseRequestLink(linkFor({ ...base, memo: { x: 1 } })), /not valid/);
    await assert.rejects(payments.parseRequestLink(linkFor({ ...base, p: 'yes' })), /not valid/);
    assert.equal((await payments.parseRequestLink(linkFor({ ...base, memo: 'Lunch' }))).memo, 'Lunch');
  });
});
