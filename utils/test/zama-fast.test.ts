// A fast cold decryption (live/zama.ts, live/zamaPublic.ts): Zama's public chain data read once per device, the
// SDK's reads made together (the per-handle ACL checks in one multicall that names one account only), and the
// encryption key fetched only after the first decryption.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  getAddress,
  parseAbi,
  toFunctionSelector,
  type Hex,
  type PublicClient,
} from 'viem';
import { bscTestnet } from 'viem/chains';

import type { Address, KeyValueStore } from '../src/api.ts';
import { deriveAccount, memoryStore } from '../src/keys.ts';
import { createZama, isAclRefusal, PREWARM_AFTER_DECRYPT_MS, type Encryptor, type Reader } from '../src/live/zama.ts';
import { createPublicReads, GET_VERSION_SELECTOR, PUBLIC_READS_KEY, PUBLIC_READS_TTL_MS, type PublicReadRules } from '../src/live/zamaPublic.ts';

const PHRASE = 'test test test test test test test test test test test junk';
const MAIN = deriveAccount(PHRASE, 'main');
const SUB = [deriveAccount(PHRASE, 'subWallet', 0), deriveAccount(PHRASE, 'subWallet', 1)];

const ACL = '0x9Adac873Ae2f737AF011f0778305Cff0B220ac36' as Address;
const KMS = '0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB' as Address;
const PROTOCOL = '0xC320dd3d4e15D8E4c20dff42fE09Aa936A88b3ED' as Address;
const TOKEN = '0x0000000000000000000000000000000000000abc' as Address;
const abi = parseAbi([
  'function getVersion() view returns (string)',
  'function getKmsSigners() view returns (address[])',
  'function persistAllowed(bytes32 handle, address account) view returns (bool)',
  'function getCurrentKmsContextAndEpoch() view returns (uint256, uint256)',
]);
const multicallAbi = parseAbi(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])']);
const SIGNERS = ['0x00000000000000000000000000000000000000a1', '0x00000000000000000000000000000000000000a2'].map((a) => getAddress(a));

const handle = (n: number): Hex => `0x${n.toString(16).padStart(60, '0')}0500` as Hex;

/** What a contract answers, by function. */
function answer(fn: string): Hex {
  if (fn === 'getVersion') return encodeFunctionResult({ abi, functionName: 'getVersion', result: 'KMSVerifier v0.4.0' });
  if (fn === 'getKmsSigners') return encodeFunctionResult({ abi, functionName: 'getKmsSigners', result: [...SIGNERS] });
  if (fn === 'getCurrentKmsContextAndEpoch') return encodeFunctionResult({ abi, functionName: 'getCurrentKmsContextAndEpoch', result: [7n, 1n] });
  if (fn === 'persistAllowed') return encodeFunctionResult({ abi, functionName: 'persistAllowed', result: true });
  throw new Error(fn);
}

/**
 * A chain behind an EIP-1193 request function: logs every eth_call as the functions it runs (a multicall as its
 * inner calls) and the addresses it names.
 */
function fakeChain() {
  const log: { fns: string[]; named: string[] }[] = [];
  const named = (data: Hex) => [...data.slice(10).matchAll(/0{24}([0-9a-f]{40})/gi)].map((m) => `0x${m[1]!.toLowerCase()}`);
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    if (method === 'eth_chainId') return '0x61';
    if (method !== 'eth_call') throw new Error(method);
    const { to, data } = (params as [{ to: Address; data: Hex }])[0];
    if (data.startsWith('0x82ad56cb')) {
      const { args } = decodeFunctionData({ abi: multicallAbi, data });
      const calls = args[0];
      const fns = calls.map((c) => decodeFunctionData({ abi, data: c.callData }).functionName);
      log.push({ fns, named: calls.flatMap((c) => named(c.callData)) });
      return encodeAbiParameters(multicallAbi[0].outputs, [fns.map((f) => ({ success: true, returnData: answer(f) }))]);
    }
    void to;
    const fn = decodeFunctionData({ abi, data }).functionName;
    log.push({ fns: [fn], named: named(data) });
    return answer(fn);
  };
  return { log, request, client: { request } as unknown as PublicClient };
}

/** A client over `chain` as live/index.ts makes the main one: batched into multicalls. */
const batchedClient = (chain: ReturnType<typeof fakeChain>) =>
  createPublicClient({ chain: bscTestnet, transport: custom({ request: chain.request }, { retryCount: 0 }), batch: { multicall: { wait: 5 } } }) as PublicClient;
const plainClient = (chain: ReturnType<typeof fakeChain>) =>
  createPublicClient({ chain: bscTestnet, transport: custom({ request: chain.request }, { retryCount: 0 }) }) as PublicClient;

const RULES: PublicReadRules = {
  chainId: 97,
  contracts: [{ address: ACL, selectors: [GET_VERSION_SELECTOR] }, { address: KMS }, { address: PROTOCOL }],
};

/**
 * A fake @fhevm/sdk decrypt client that reads the chain the way the real one does with batchRpcCalls: the versions
 * together, then the signers, then every ACL check together; then "asks the relayer" (values read off the handle).
 */
function sdkLikeReader(client: PublicClient, log: { relayer: number; fail?: (n: number) => Error | undefined }): Reader {
  const reader = {
    async generateTransportKeyPair() {
      return { id: 1 };
    },
    async signDecryptionPermit(p: { signerAddress: Address }) {
      await Promise.all([ACL, KMS, PROTOCOL].map((address) => client.readContract({ address, abi, functionName: 'getVersion' })));
      return { user: p.signerAddress };
    },
    async decryptValuesFromPairs(p: { pairs: { encryptedValue: Hex; contractAddress: Address }[]; signedPermit: { user: Address } }) {
      const checks = p.pairs.flatMap((x) => [
        client.readContract({ address: ACL, abi, functionName: 'persistAllowed', args: [x.encryptedValue, p.signedPermit.user] }),
        client.readContract({ address: ACL, abi, functionName: 'persistAllowed', args: [x.encryptedValue, x.contractAddress] }),
      ]);
      assert.ok((await Promise.all(checks)).every(Boolean));
      const signers = await client.readContract({ address: KMS, abi, functionName: 'getKmsSigners' });
      assert.deepEqual(signers, [...SIGNERS]);
      const n = ++log.relayer;
      const failure = log.fail?.(n);
      if (failure) throw failure;
      return p.pairs.map((x) => ({ value: BigInt(`0x${x.encryptedValue.slice(2, 62)}`) }));
    },
    async serializeTransportKeyPair() {
      return { publicKey: 'p', privateKey: 'k' };
    },
    async serializeSignedDecryptionPermit() {
      return {};
    },
    async parseTransportKeyPair() {
      return { id: 1 };
    },
    async parseSignedDecryptionPermit() {
      return {};
    },
    async decryptPublicValuesWithSignatures() {
      throw new Error('not used');
    },
  };
  return reader as unknown as Reader;
}

describe('Zama public reads (zamaPublic.ts)', () => {
  it('reads public data once per device, shares a read made together, and reuses it on the next page', async () => {
    const store = memoryStore();
    const chain = fakeChain();
    const page = () => createPublicReads({ store }).wrap(plainClient(chain), RULES);

    const first = page();
    const [a, b] = await Promise.all([
      first.readContract({ address: KMS, abi, functionName: 'getKmsSigners' }),
      first.readContract({ address: KMS, abi, functionName: 'getKmsSigners' }),
    ]);
    assert.deepEqual(a, [...SIGNERS]);
    assert.deepEqual(b, [...SIGNERS]);
    assert.equal(chain.log.filter((x) => x.fns.includes('getKmsSigners')).length, 1, 'one read for both callers');

    await new Promise((r) => setTimeout(r, 10)); // saved
    chain.log.length = 0;
    const reads = createPublicReads({ store });
    const next = reads.wrap(plainClient(chain), RULES);
    assert.deepEqual(await next.readContract({ address: KMS, abi, functionName: 'getKmsSigners' }), [...SIGNERS]);
    assert.equal(await next.readContract({ address: ACL, abi, functionName: 'getVersion' }), 'KMSVerifier v0.4.0');
    assert.equal(chain.log.filter((x) => x.fns.includes('getKmsSigners')).length, 0, 'the next page reads nothing for it');
    assert.ok(reads.fromDevice());
  });

  it('never keeps a read that names a user (the ACL\'s persistAllowed), nor a contract outside the rules', async () => {
    const store = memoryStore();
    const chain = fakeChain();
    const client = createPublicReads({ store }).wrap(plainClient(chain), RULES);
    for (let i = 0; i < 2; i++) {
      await client.readContract({ address: ACL, abi, functionName: 'persistAllowed', args: [handle(1), MAIN.address] });
      await client.readContract({ address: TOKEN, abi, functionName: 'getVersion' });
    }
    assert.equal(chain.log.filter((x) => x.fns.includes('persistAllowed')).length, 2);
    assert.equal(chain.log.filter((x) => x.fns.includes('getVersion')).length, 2);
    await new Promise((r) => setTimeout(r, 10));
    const raw = (await store.get(PUBLIC_READS_KEY)) ?? '';
    assert.ok(!raw.toLowerCase().includes(MAIN.address.slice(2).toLowerCase()), 'no user address on the device');
  });

  it('reads again once a day has passed, and clear() forgets the device copy', async () => {
    const store = memoryStore();
    const chain = fakeChain();
    let now = 1_000_000;
    const page = () => createPublicReads({ store, now: () => now });
    await page().wrap(plainClient(chain), RULES).readContract({ address: KMS, abi, functionName: 'getKmsSigners' });
    await new Promise((r) => setTimeout(r, 10));
    now += PUBLIC_READS_TTL_MS + 1;
    chain.log.length = 0;
    const reads = page();
    await reads.wrap(plainClient(chain), RULES).readContract({ address: KMS, abi, functionName: 'getKmsSigners' });
    assert.equal(chain.log.length, 1, 'expired: read again');
    assert.equal(reads.fromDevice(), false);

    await new Promise((r) => setTimeout(r, 10));
    await reads.clear();
    assert.equal(await store.get(PUBLIC_READS_KEY), null);
  });

  it('on a miss, asks the reads the SDK makes next in the same multicall', async () => {
    const chain = fakeChain();
    const rules: PublicReadRules = { ...RULES, prefetch: [{ address: PROTOCOL, data: toFunctionSelector('function getCurrentKmsContextAndEpoch()') }] };
    const client = createPublicReads().wrap(batchedClient(chain), rules);
    await Promise.all([ACL, KMS, PROTOCOL].map((address) => client.readContract({ address, abi, functionName: 'getVersion' })));
    assert.deepEqual(chain.log.map((x) => x.fns), [['getVersion', 'getVersion', 'getVersion', 'getCurrentKmsContextAndEpoch']]);
    chain.log.length = 0;
    assert.deepEqual(await client.readContract({ address: PROTOCOL, abi, functionName: 'getCurrentKmsContextAndEpoch' }), [7n, 1n]);
    assert.equal(chain.log.length, 0, 'already there');
  });

  it('keeps the answer to eth_chainId only where asked (the Sepolia check)', async () => {
    let asked = 0;
    const base = { getChainId: async () => (asked++, 11155111) } as unknown as PublicClient;
    const reads = createPublicReads();
    const sepolia = reads.wrap(base, { chainId: 11155111, contracts: [], chainIdCheck: true });
    assert.equal(await sepolia.getChainId(), 11155111);
    assert.equal(await sepolia.getChainId(), 11155111);
    assert.equal(asked, 1);
    const other = reads.wrap(base, { chainId: 97, contracts: [] });
    await other.getChainId();
    assert.equal(asked, 2);
  });
});

describe('fast cold decryption (zama.ts)', () => {
  function setup(store: KeyValueStore = memoryStore(), fail?: (n: number) => Error | undefined) {
    const main = fakeChain();
    const solo = fakeChain();
    const log = { relayer: 0, fail };
    const publicReads = createPublicReads({ store });
    const zama = createZama(
      batchedClient(main),
      () => [TOKEN],
      undefined,
      { client: solo.client, isMain: (a) => a === MAIN.address },
      { makeReader: (client) => sdkLikeReader(client, log), publicReads },
    );
    return { main, solo, zama, log, publicReads };
  }

  it('checks every handle\'s ACL in one multicall, and a second page on the device reads no public data', async () => {
    const store = memoryStore();
    const first = setup(store);
    const items = [1, 2, 3].map((n) => ({ contract: TOKEN, handle: handle(n) }));
    assert.deepEqual(await first.zama.decryptMany(MAIN, items), [1n, 2n, 3n]);
    const acl = first.main.log.filter((x) => x.fns.includes('persistAllowed'));
    assert.equal(acl.length, 1, 'one request for the six ACL checks');
    assert.equal(acl[0]!.fns.length, 6);
    assert.equal(first.main.log.length, 3, 'versions (with the KMS context), ACL, signers');

    await new Promise((r) => setTimeout(r, 10));
    const next = setup(store);
    await next.zama.decryptMany(MAIN, items);
    assert.deepEqual(next.main.log.map((x) => x.fns[0]), ['persistAllowed'], 'only the ACL check: the rest is on the device');
  });

  it("a sub-wallet's ACL checks go in one request naming it alone, never with another account's", async () => {
    const { solo, zama } = setup();
    const results = await Promise.all(
      SUB.map((account, i) => zama.decryptMany(account, [1, 2].map((n) => ({ contract: TOKEN, handle: handle(10 * (i + 1) + n) })))),
    );
    assert.deepEqual(results, [[11n, 12n], [21n, 22n]]);
    const acl = solo.log.filter((x) => x.fns.includes('persistAllowed'));
    assert.equal(acl.length, 2, 'one request per sub-wallet');
    for (const req of acl) {
      const users = new Set(req.named.filter((a) => SUB.some((s) => s.address.toLowerCase() === a) || a === MAIN.address.toLowerCase()));
      assert.equal(users.size, 1, `one account per request, got ${[...users].join(', ')}`);
      assert.ok(req.fns.every((f) => f === 'persistAllowed'), 'nothing else rides along');
    }
  });

  it('when a decryption fails with public data from an earlier page, reads it fresh and tries once more', async () => {
    const store = memoryStore();
    await setup(store).zama.decryptMany(MAIN, [{ contract: TOKEN, handle: handle(1) }]);
    await new Promise((r) => setTimeout(r, 10));
    const next = setup(store, (n) => (n === 1 ? new Error('relayer: unknown KMS context') : undefined));
    assert.deepEqual(await next.zama.decryptMany(MAIN, [{ contract: TOKEN, handle: handle(2) }]), [2n]);
    assert.equal(next.log.relayer, 2);
    assert.ok(next.main.log.some((x) => x.fns.includes('getKmsSigners')), 'signers read again from the chain');
  });

  it('also reads fresh when signing the permit fails with public data from an earlier page', async () => {
    const store = memoryStore();
    await setup(store).zama.decryptMany(MAIN, [{ contract: TOKEN, handle: handle(1) }]);
    await new Promise((r) => setTimeout(r, 10));
    const chain = fakeChain();
    const log = { relayer: 0 };
    let signs = 0;
    const zama = createZama(batchedClient(chain), () => [TOKEN], undefined, undefined, {
      publicReads: createPublicReads({ store }),
      makeReader: (client) => {
        const r = sdkLikeReader(client, log);
        const sign = r.signDecryptionPermit.bind(r);
        return Object.assign(r, {
          signDecryptionPermit: async (p: never) => {
            const signed = await sign(p); // reads the (stored) public data first, like the SDK
            if (++signs === 1) throw new Error('unknown KMS context');
            return signed;
          },
        }) as Reader;
      },
    });
    assert.deepEqual(await zama.decryptMany(MAIN, [{ contract: TOKEN, handle: handle(2) }]), [2n]);
    assert.equal(signs, 2);
    assert.ok(chain.log.some((x) => x.fns.includes('getKmsSigners')), 'signers read again from the chain');
  });

  it('does not retry an ACL refusal, nor a failure with nothing from an earlier page', async () => {
    const acl = Object.assign(new Error('User is not authorized'), { name: 'AclUserDecryptionError' });
    assert.ok(isAclRefusal(acl));
    const store = memoryStore();
    await setup(store).zama.decryptMany(MAIN, [{ contract: TOKEN, handle: handle(1) }]);
    await new Promise((r) => setTimeout(r, 10));
    const next = setup(store, () => acl);
    await assert.rejects(next.zama.decryptMany(MAIN, [{ contract: TOKEN, handle: handle(2) }]), /not authorized/);
    assert.equal(next.log.relayer, 1);
    assert.ok(await store.get(PUBLIC_READS_KEY), 'the device copy is kept');

    const fresh = setup(memoryStore(), () => new Error('relayer down'));
    await assert.rejects(fresh.zama.decryptMany(MAIN, [{ contract: TOKEN, handle: handle(3) }]), /relayer down/);
    assert.equal(fresh.log.relayer, 1);
  });

  it('prewarm() fetches the encryption key only after the first decryption; encrypt() at once', async () => {
    let made = 0;
    const encryptor = (): Encryptor => {
      made++;
      return {
        ready: Promise.resolve(),
        encryptValues: async () => ({ encryptedValues: [handle(1)], inputProof: '0x01' }),
      } as unknown as Encryptor;
    };
    const chain = fakeChain();
    const zama = createZama(batchedClient(chain), () => [TOKEN], undefined, undefined, {
      makeReader: (client) => sdkLikeReader(client, { relayer: 0 }),
      makeEncryptor: encryptor,
      publicReads: createPublicReads({ store: memoryStore() }),
    });
    zama.prewarm();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(made, 0, 'not before the balance');
    await zama.decryptMany(MAIN, [{ contract: TOKEN, handle: handle(5) }]);
    assert.equal(made, 0, 'not right away either');
    await new Promise((r) => setTimeout(r, PREWARM_AFTER_DECRYPT_MS + 50));
    assert.equal(made, 1, 'after the first decryption');

    const other = createZama(batchedClient(chain), () => [TOKEN], undefined, undefined, { makeEncryptor: encryptor, publicReads: createPublicReads() });
    other.prewarm();
    const out = await other.encrypt(TOKEN, MAIN.address, [1n]);
    assert.equal(out.inputProof, '0x01');
    assert.equal(made, 2, 'encrypt() does not wait');
  });
});
