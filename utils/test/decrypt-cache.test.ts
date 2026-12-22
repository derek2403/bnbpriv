// Reading private balances fast when nothing changed: the sealed handle -> value cache and the saved decryption
// permit (live/decryptCache.ts, live/zama.ts), against an in-memory store and a fake Zama decrypt client that counts
// what would go to the relayer.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { PublicClient } from 'viem';

import type { Address, Hex, KeyValueStore } from '../src/api.ts';
import { deriveAccount, memoryStore, voucherSecret, type Session } from '../src/keys.ts';
import { createDecryptCache, DECRYPT_CACHE_RECORD, valueKey } from '../src/live/decryptCache.ts';
import { createRecords } from '../src/live/records.ts';
import { createZama, MAX_PERMIT_CONTRACTS, type DecryptItem, type Reader } from '../src/live/zama.ts';

const PHRASE_A = 'test test test test test test test test test test test junk';
const PHRASE_B = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const start = (phrase: string): Session => ({
  phrase,
  main: deriveAccount(phrase, 'main'),
  subWallet: (i) => deriveAccount(phrase, 'subWallet', i),
  receive: (i) => deriveAccount(phrase, 'receive', i),
  voucherSecret: (i) => voucherSecret(phrase, i),
});
const SESSIONS = { a: start(PHRASE_A), b: start(PHRASE_B) };

/** A euint64 handle (type byte 5 at byte 30) whose fake cleartext is `value`. */
const handle = (value: number, salt = 0): Hex =>
  `0x${value.toString(16).padStart(16, '0')}${salt.toString(16).padStart(44, '0')}0500` as Hex;
const ZERO = `0x${'0'.repeat(64)}` as Hex;
const contract = (i: number) => `0x${(i + 1).toString(16).padStart(40, '0')}` as Address;
const TOKENS = Array.from({ length: 12 }, (_, i) => contract(i));
const SECRET = 'feedfacecafebeef'; // the fake transport private key

/** A fake @fhevm/sdk decrypt client: every call is logged, values are read off the handle. */
function fakeReader(log: { calls: string[]; pairs: Hex[][]; refuse: Set<number>; keys: number }): Reader {
  const reader = {
    async generateTransportKeyPair() {
      log.calls.push('keygen');
      return { publicKey: `0x${(++log.keys).toString(16).padStart(4, '0')}`, tkmsVersion: 'fake', id: log.keys };
    },
    async signDecryptionPermit(p: { contractAddresses: Address[]; transportKeyPair: { id: number }; delegatorAddress?: Address }) {
      log.calls.push('sign');
      assert.ok(p.contractAddresses.length <= MAX_PERMIT_CONTRACTS);
      return { id: p.transportKeyPair.id, contracts: p.contractAddresses, delegator: p.delegatorAddress };
    },
    async serializeTransportKeyPair(p: { transportKeyPair: { publicKey: string; id: number } }) {
      return { publicKey: p.transportKeyPair.publicKey, privateKey: `${SECRET}${p.transportKeyPair.id}`, tkmsVersion: 'fake' };
    },
    async serializeSignedDecryptionPermit(p: { signedPermit: unknown }) {
      return { version: 1, ...(p.signedPermit as object) };
    },
    async parseTransportKeyPair(p: { publicKey: string; privateKey: string }) {
      log.calls.push('parse-key');
      return { publicKey: p.publicKey, tkmsVersion: 'fake', id: Number(p.privateKey.slice(SECRET.length)) };
    },
    async parseSignedDecryptionPermit(p: { serializedPermit: { id: number; contracts: Address[] } }) {
      log.calls.push('parse-permit');
      return { ...p.serializedPermit };
    },
    async decryptValuesFromPairs(p: { pairs: { encryptedValue: Hex }[]; signedPermit: { id: number } }) {
      log.calls.push('decrypt');
      if (log.refuse.has(p.signedPermit.id)) throw new Error('relayer: invalid permit');
      log.pairs.push(p.pairs.map((x) => x.encryptedValue));
      return p.pairs.map((x) => ({ value: BigInt(`0x${x.encryptedValue.slice(2, 18)}`) }));
    },
    async decryptPublicValuesWithSignatures() {
      throw new Error('not used');
    },
  };
  return reader as unknown as Reader;
}

/** A device: one store, the unlocked wallet switchable (null: locked); page() is a new page load (new Zama and cache). */
function device(base: KeyValueStore = memoryStore()) {
  let current: Session | null = SESSIONS.a;
  const session = () => {
    if (!current) throw new Error('The wallet is locked');
    return current;
  };
  const log = { calls: [] as string[], pairs: [] as Hex[][], refuse: new Set<number>(), keys: 0 };
  const page = (contracts: Address[] = TOKENS) => {
    const cache = createDecryptCache({ records: createRecords(base, session), session });
    const isMain = (a: Address) => {
      try {
        return a === session().main.address;
      } catch {
        return false;
      }
    };
    const reader = fakeReader(log);
    return createZama({} as PublicClient, () => contracts, undefined, { client: {} as PublicClient, isMain }, { cache, makeReader: () => reader });
  };
  const count = (what: string) => log.calls.filter((c) => c === what).length;
  const reset = () => {
    log.calls.length = 0;
    log.pairs.length = 0;
  };
  return { base, session, log, page, count, reset, use: (w: keyof typeof SESSIONS | null) => (current = w ? SESSIONS[w] : null) };
}

const items = (...list: [number, Hex][]): DecryptItem[] => list.map(([c, h]) => ({ contract: TOKENS[c]!, handle: h }));

describe('decrypt cache', () => {
  it('a miss asks the relayer, a hit does not, a partial hit asks only for the new handles', async () => {
    const d = device();
    const zama = d.page();
    const a = handle(1_000_000);
    const b = handle(2_500, 1);
    const c = handle(7, 2);
    assert.deepEqual(await zama.decryptMany(SESSIONS.a.main, items([0, a], [1, b])), [1_000_000n, 2_500n]);
    assert.equal(d.count('decrypt'), 1);
    assert.deepEqual(d.log.pairs, [[a, b]]);

    d.reset();
    assert.deepEqual(await zama.decryptMany(SESSIONS.a.main, items([0, a], [1, b])), [1_000_000n, 2_500n]);
    assert.equal(d.count('decrypt'), 0, 'a hit sends nothing');

    d.reset();
    assert.deepEqual(await zama.decryptMany(SESSIONS.a.main, items([1, b], [0, c], [0, a])), [2_500n, 7n, 1_000_000n]);
    assert.deepEqual(d.log.pairs, [[c]], 'only the unseen handle goes out');
  });

  it('reads zero handles as 0 without any request', async () => {
    const d = device();
    assert.deepEqual(await d.page().decryptMany(SESSIONS.a.main, items([0, ZERO], [3, ZERO])), [0n, 0n]);
    assert.deepEqual(d.log.calls, []);
  });

  it('after a reload an unchanged balance needs no relayer request, and new handles use the saved permit', async () => {
    const d = device();
    const a = handle(42);
    await d.page().decryptMany(SESSIONS.a.main, items([0, a]));
    assert.equal(d.count('sign'), 1);

    d.reset();
    const next = d.page();
    assert.deepEqual(await next.decryptMany(SESSIONS.a.main, items([0, a])), [42n]);
    assert.deepEqual(d.log.calls, [], 'no keypair, no signature, no request');

    d.reset();
    assert.deepEqual(await next.decryptMany(SESSIONS.a.main, items([0, handle(43, 1)])), [43n]);
    assert.equal(d.count('keygen'), 0);
    assert.equal(d.count('sign'), 0, 'the permit signed on the earlier page is used');
    assert.equal(d.count('parse-permit'), 1);
    assert.equal(d.count('decrypt'), 1);
  });

  it('is sealed at rest: no cleartext value, handle, address or transport key in the store', async () => {
    const base = memoryStore();
    const written: string[] = [];
    const spy: KeyValueStore = { ...base, set: async (k, v) => (written.push(k), base.set(k, v)) };
    const d = device(spy);
    const a = handle(987_654_321);
    await d.page().decryptMany(SESSIONS.a.main, items([0, a]));
    const name = `snap:${DECRYPT_CACHE_RECORD}:${SESSIONS.a.main.address}`;
    assert.ok(written.includes(name));
    const raw = (await Promise.all([...new Set(written)].map((k) => base.get(k)))).join('\n').toLowerCase();
    assert.ok(raw.includes('"sealed":1'));
    for (const clear of ['987654321', a.slice(2), SESSIONS.a.main.address.slice(2).toLowerCase(), TOKENS[0]!.slice(2), SECRET, 'publickey']) {
      assert.ok(!raw.includes(clear.toLowerCase()), `${clear} is readable in storage`);
    }
  });

  it('is keyed per account: one account\'s values are not served to another, nor to the same account as delegate', async () => {
    const d = device();
    const zama = d.page();
    const a = handle(5);
    await zama.decryptMany(SESSIONS.a.main, items([0, a]));
    d.reset();
    await zama.decryptMany(SESSIONS.a.subWallet(0), items([0, a]));
    assert.equal(d.count('decrypt'), 1, 'a sub-wallet asks for itself');
    d.reset();
    await zama.decryptManyAs(SESSIONS.a.subWallet(1), SESSIONS.a.main.address, TOKENS.slice(0, 2), items([0, a]));
    assert.equal(d.count('decrypt'), 1, 'a delegated read asks for itself');
    assert.notEqual(valueKey(SESSIONS.a.main.address, undefined, TOKENS[0]!, a), valueKey(SESSIONS.a.subWallet(0).address, undefined, TOKENS[0]!, a));
    assert.notEqual(valueKey(SESSIONS.a.main.address, undefined, TOKENS[0]!, a), valueKey(SESSIONS.a.main.address, undefined, TOKENS[1]!, a));

    // Another wallet unlocked on the same device sees nothing of the first one's cache.
    d.use('b');
    d.reset();
    const other = d.page();
    await other.decryptMany(SESSIONS.b.main, items([0, a]));
    assert.equal(d.count('decrypt'), 1);
  });

  it('works without a cache while locked mid-read, and never saves into another wallet', async () => {
    const d = device();
    const zama = d.page();
    d.use(null);
    // Locked: no cache, still decrypts (the caller holds the account).
    assert.deepEqual(await zama.decryptMany(SESSIONS.a.main, items([0, handle(9)])), [9n]);
    d.use('a');
    d.reset();
    await zama.decryptMany(SESSIONS.a.main, items([0, handle(9)]));
    assert.equal(d.count('decrypt'), 1, 'nothing was cached while locked');
  });

  it('shares one keypair, one signature and one request between calls made together', async () => {
    const d = device();
    const zama = d.page();
    const a = handle(11);
    const b = handle(12, 1);
    const results = await Promise.all([
      zama.decryptMany(SESSIONS.a.main, items([0, a], [1, b])),
      zama.decryptMany(SESSIONS.a.main, items([1, b], [0, a])),
      zama.decrypt(SESSIONS.a.main, TOKENS[0]!, [a]),
    ]);
    assert.deepEqual(results, [[11n, 12n], [12n, 11n], [11n]]);
    assert.equal(d.count('keygen'), 1);
    assert.equal(d.count('sign'), 1);
    assert.equal(d.count('decrypt'), 1);
  });

  it('keeps at most 10 contracts per permit', async () => {
    const d = device();
    const zama = d.page();
    await zama.decryptMany(SESSIONS.a.main, TOKENS.map((_, i) => ({ contract: TOKENS[i]!, handle: handle(i + 1, i) })));
    assert.equal(d.count('sign'), 2, '12 contracts: two permits');
    assert.equal(d.count('decrypt'), 2);
  });

  it('signs a new permit when the relayer refuses a saved one', async () => {
    const d = device();
    await d.page().decryptMany(SESSIONS.a.main, items([0, handle(1)]));
    d.log.refuse.add(1); // the first permit's id
    d.reset();
    assert.deepEqual(await d.page().decryptMany(SESSIONS.a.main, items([0, handle(2, 1)])), [2n]);
    assert.equal(d.count('sign'), 1);
    assert.equal(d.count('decrypt'), 2);
    d.reset();
    assert.deepEqual(await d.page().decryptMany(SESSIONS.a.main, items([0, handle(3, 2)])), [3n]);
    assert.equal(d.count('sign'), 0, 'the new permit was saved in place of the refused one');
  });

  it('does not reuse a saved permit past its expiry', async () => {
    const d = device();
    const realNow = Date.now;
    try {
      await d.page().decryptMany(SESSIONS.a.main, items([0, handle(1)]));
      Date.now = () => realNow() + 86_400_000;
      d.reset();
      await d.page().decryptMany(SESSIONS.a.main, items([0, handle(2, 1)]));
      assert.equal(d.count('parse-permit'), 0);
      assert.equal(d.count('sign'), 1);
    } finally {
      Date.now = realNow;
    }
  });
});
