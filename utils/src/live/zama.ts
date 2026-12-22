import { bscTestnet as fhevmBscTestnet, sepolia as fhevmSepolia } from '@fhevm/sdk/chains';
import { createFhevmClient, createFhevmDecryptClient, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { createPublicClient, http, type HDAccount, type PublicClient } from 'viem';

import type { Address, Hex } from '../api.ts';
import { permitKey, valueKey, type DecryptCache } from './decryptCache.ts';

/**
 * Zama's SDK for BNB testnet. Two clients:
 * - a decrypt client, ready in seconds, to read your own balances;
 * - an encrypt client, which first downloads Zama's public key (about 4.6 MB), to make encrypted inputs.
 * The SDK calls the global `fetch`; the apps replace it with the Nym-routed fetch before creating the core.
 */
export interface Zama {
  /** Encrypts values for (contract, user) in one input proof: bigints as euint64, booleans as ebool. */
  encrypt(contract: Address, user: Address, values: (bigint | boolean)[]): Promise<{ handles: Hex[]; inputProof: Hex }>;
  /**
   * Decrypts handles of `contract` that `account` may read. Signs one permit per day for each group of 10 of
   * `contracts` (Zama's limit per permit) when first needed.
   */
  decrypt(account: HDAccount, contract: Address, handles: Hex[]): Promise<bigint[]>;
  /**
   * Decrypts handles of several contracts that `account` may read, in as few requests as Zama allows: one per
   * permit (at most 10 contracts each) and per 2048 encrypted bits (32 balances). Zero handles read as 0 without
   * a request. The values come back in the order of `items`.
   */
  decryptMany(account: HDAccount, items: DecryptItem[]): Promise<bigint[]>;
  /**
   * Decrypts handles of `contract` that belong to `owner`, who gave `account` read access in Zama's ACL
   * (delegateForUserDecryption). Signs one delegated permit per (account, owner, contracts); `contracts` must all be
   * covered by the owner's grant.
   */
  decryptAs(account: HDAccount, owner: Address, contracts: Address[], contract: Address, handles: Hex[]): Promise<bigint[]>;
  /** decryptMany for `owner`'s values, read with the access the owner gave `account` (as decryptAs). */
  decryptManyAs(account: HDAccount, owner: Address, contracts: Address[], items: DecryptItem[]): Promise<bigint[]>;
  decryptPublic(handle: Hex): Promise<{ value: bigint; proof: Hex }>;
  /** Public decryption of several handles in one request (no proof), e.g. amounts anyone may read. */
  decryptPublicMany(handles: Hex[]): Promise<bigint[]>;
  /** Starts the slow key download early (call when the app opens). */
  prewarm(): void;
}

/** One encrypted value to decrypt and the contract it belongs to. */
export interface DecryptItem {
  contract: Address;
  handle: Hex;
}

const PERMIT_SECONDS = 86_400; // Zama permits run in whole days
/** Most contracts one permit may name (@fhevm/sdk MAX_USER_DECRYPT_CONTRACT_ADDRESSES). */
export const MAX_PERMIT_CONTRACTS = 10;
/** Most encrypted bits one decryption request may carry (@fhevm/sdk MAX_KMS_DECRYPT_DECRYPTION_BIT_LIMIT). */
const MAX_REQUEST_BITS = 2048;
const ZERO_HANDLE = /^0x0{64}$/i;

/** Encrypted bits of a handle, from its type byte (byte 30): ebool 2, euintN N, eaddress 160. */
export function handleBits(handle: Hex): number {
  const type = parseInt(handle.slice(2 + 30 * 2, 2 + 31 * 2), 16);
  return ({ 0: 2, 2: 8, 3: 16, 4: 32, 5: 64, 6: 128, 7: 160, 8: 256 } as Record<number, number>)[type] ?? 256;
}

/** `list` cut into groups of at most `size`, in order. */
export function chunk<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * How `items` (already without zero handles) go out: grouped by the permit group their contract is in, then cut
 * so no request carries more than 2048 bits. Returns, per request, the group and the indexes into `items`.
 */
export function planRequests(items: readonly DecryptItem[], groups: readonly Address[][]): { group: Address[]; indexes: number[] }[] {
  const groupOf = (contract: Address) => {
    const c = contract.toLowerCase();
    const g = groups.find((list) => list.some((x) => x.toLowerCase() === c));
    if (!g) throw new Error(`The decryption permit doesn't cover ${contract}`);
    return g;
  };
  const byGroup = new Map<Address[], number[]>();
  items.forEach((item, i) => {
    const g = groupOf(item.contract);
    byGroup.set(g, [...(byGroup.get(g) ?? []), i]);
  });
  const out: { group: Address[]; indexes: number[] }[] = [];
  for (const [group, indexes] of byGroup) {
    let current: number[] = [];
    let bits = 0;
    for (const i of indexes) {
      const b = handleBits(items[i]!.handle);
      if (current.length > 0 && bits + b > MAX_REQUEST_BITS) {
        out.push({ group, indexes: current });
        current = [];
        bits = 0;
      }
      current.push(i);
      bits += b;
    }
    if (current.length > 0) out.push({ group, indexes: current });
  }
  return out;
}

/** What createZama uses beyond the chain clients. */
export interface ZamaOptions {
  /**
   * The device's sealed cache of decrypted values and permits (live/decryptCache.ts). With it, handles already
   * decrypted are not sent to the relayer again, and a permit signed on an earlier page is used until it expires.
   */
  cache?: DecryptCache;
  /** Makes the decrypt client for a public client (tests pass a fake; default @fhevm/sdk's createFhevmDecryptClient). */
  makeReader?: (client: PublicClient) => Reader;
}

type DecryptClient = ReturnType<typeof createFhevmDecryptClient>;
/** The part of @fhevm/sdk's decrypt client Zama uses. */
export type Reader = Pick<
  DecryptClient,
  | 'generateTransportKeyPair'
  | 'signDecryptionPermit'
  | 'decryptValuesFromPairs'
  | 'decryptPublicValuesWithSignatures'
  | 'serializeTransportKeyPair'
  | 'parseTransportKeyPair'
  | 'serializeSignedDecryptionPermit'
  | 'parseSignedDecryptionPermit'
>;
type Permit = {
  keyPair: Awaited<ReturnType<Reader['parseTransportKeyPair']>>;
  signed: Awaited<ReturnType<Reader['signDecryptionPermit']>>;
  /** Read back from the device's cache (not signed by this page): if the relayer refuses it, sign a new one. */
  restored?: boolean;
};

/** A permit is not used in its last 5 minutes (a request may take a while through the mixnet). */
const PERMIT_MARGIN_MS = 300_000;

/**
 * `solo`: decrypting reads the ACL with the reader's address (persistAllowed), so accounts other than the main one
 * decrypt through an unbatched client: one-time addresses and sub-wallets must not share a request with each other.
 */
export function createZama(
  publicClient: PublicClient,
  contracts: () => Address[],
  sepoliaRpcUrl?: string,
  solo?: { client: PublicClient; isMain: (address: Address) => boolean },
  options: ZamaOptions = {},
): Zama {
  setFhevmRuntimeConfig({});
  const cache = options.cache;
  let encryptor: ReturnType<typeof makeEncryptor> | undefined;
  let reader: Reader | undefined;
  let soloReader: Reader | undefined;
  const makeEncryptor = () =>
    createFhevmClient({
      chain: fhevmBscTestnet,
      publicClient,
      options: {
        // Zama publishes the fingerprint of its key on Ethereum Sepolia, so the download is checked there.
        keyVerification: {
          chain: fhevmSepolia,
          client: createPublicClient({ transport: http(sepoliaRpcUrl ?? 'https://ethereum-sepolia-rpc.publicnode.com') }) as PublicClient,
        },
      },
    });
  const makeReader = options.makeReader ?? ((client: PublicClient): Reader => createFhevmDecryptClient({ chain: fhevmBscTestnet, publicClient: client }));
  const getEncryptor = () => (encryptor ??= makeEncryptor());
  const getReader = () => (reader ??= makeReader(publicClient));
  /** The reader for `account`'s own decryptions (and its permit). */
  const readerFor = (account: Address) => (solo && !solo.isMain(account) ? (soloReader ??= makeReader(solo.client)) : getReader());

  const permits = new Map<string, { permit: Promise<Permit>; expires: number }>();

  /** A permit read back from the device's cache, or undefined if there is none or it doesn't parse. */
  async function restorePermit(fhevm: Reader, key: string): Promise<{ permit: Permit; expires: number } | undefined> {
    const stored = await cache?.permit(key);
    if (!stored || stored.expires - PERMIT_MARGIN_MS <= Date.now()) return undefined;
    try {
      const keyPair = await fhevm.parseTransportKeyPair(stored.keyPair);
      const signed = await fhevm.parseSignedDecryptionPermit({ serializedPermit: stored.permit as never, transportKeyPair: keyPair });
      return { permit: { keyPair, signed, restored: true }, expires: stored.expires };
    } catch {
      void cache?.dropPermit(key);
      return undefined;
    }
  }

  /**
   * `account`'s permit for one group of at most 10 contracts (its own values, or with `owner` the values `owner`
   * gave it access to): the one this page already has, else the one saved on the device, else a new one, signed once
   * and shared by every call made meanwhile (and saved for the next page). A permit that failed is not kept.
   */
  function permitFor(account: HDAccount, group: Address[], owner?: Address): Promise<Permit> {
    const key = `${account.address}:${owner ?? ''}:${group.map((c) => c.toLowerCase()).sort().join(',')}`.toLowerCase();
    const cached = permits.get(key);
    if (cached && cached.expires > Date.now()) return cached.permit;
    const stored = permitKey(account.address, owner, group);
    const wallet = cache?.owner();
    const entry = { permit: undefined as unknown as Promise<Permit>, expires: Date.now() + PERMIT_SECONDS * 1000 - PERMIT_MARGIN_MS };
    const permit = (async (): Promise<Permit> => {
      const fhevm = readerFor(account.address);
      const restored = await restorePermit(fhevm, stored);
      if (restored) {
        entry.expires = restored.expires - PERMIT_MARGIN_MS;
        return restored.permit;
      }
      const keyPair = await fhevm.generateTransportKeyPair();
      // A little in the past, so a fast local clock doesn't make the permit "not valid yet".
      const startTimestamp = Math.floor(Date.now() / 1000) - 60;
      const signed = await fhevm.signDecryptionPermit({
        contractAddresses: group,
        startTimestamp,
        durationSeconds: PERMIT_SECONDS,
        signerAddress: account.address,
        signer: { signTypedData: (p: Parameters<HDAccount['signTypedData']>[0]) => account.signTypedData(p) },
        transportKeyPair: keyPair,
        ...(owner ? { delegatorAddress: owner } : {}),
      });
      if (cache) {
        // Saved for the next page; a permit that can't be saved still serves this one.
        try {
          const [pair, serialized] = await Promise.all([
            fhevm.serializeTransportKeyPair({ transportKeyPair: keyPair }),
            fhevm.serializeSignedDecryptionPermit({ signedPermit: signed }),
          ]);
          await cache.savePermit(stored, { keyPair: pair, permit: serialized, expires: (startTimestamp + PERMIT_SECONDS) * 1000 }, wallet);
        } catch {
          // best effort
        }
      }
      return { keyPair, signed };
    })();
    entry.permit = permit;
    permits.set(key, entry);
    permit.catch(() => {
      if (permits.get(key)?.permit === permit) permits.delete(key);
    });
    return permit;
  }

  /** Forgets a permit the relayer refused (this page's copy and the device's), so the next call signs a new one. */
  function dropPermit(account: HDAccount, group: Address[], owner: Address | undefined, permit: Promise<Permit>) {
    const key = `${account.address}:${owner ?? ''}:${group.map((c) => c.toLowerCase()).sort().join(',')}`.toLowerCase();
    if (permits.get(key)?.permit === permit) permits.delete(key);
    return cache?.dropPermit(permitKey(account.address, owner, group));
  }

  /** Asks the relayer for `items`: one request per permit group and per 2048 bits, all at once. */
  async function fetchValues(account: HDAccount, groups: Address[][], items: DecryptItem[], owner?: Address): Promise<bigint[]> {
    const values: bigint[] = [];
    await Promise.all(
      planRequests(items, groups).map(async ({ group, indexes }) => {
        const ask = async (permit: Permit) =>
          readerFor(account.address).decryptValuesFromPairs({
            pairs: indexes.map((k) => ({ encryptedValue: items[k]!.handle, contractAddress: items[k]!.contract })),
            transportKeyPair: permit.keyPair,
            signedPermit: permit.signed,
          });
        const pending = permitFor(account, group, owner);
        const permit = await pending;
        let clear: Awaited<ReturnType<typeof ask>>;
        try {
          clear = await ask(permit);
        } catch (e) {
          // A permit saved by an earlier page may no longer be accepted (e.g. Zama's signers changed): sign a new one, once.
          if (!permit.restored) throw e;
          await dropPermit(account, group, owner, pending);
          clear = await ask(await permitFor(account, group, owner));
        }
        indexes.forEach((k, j) => (values[k] = BigInt(clear[j]!.value as bigint)));
      }),
    );
    return values;
  }

  /** Values being asked for right now, by cache key, so calls made together share one request per value. */
  const inflight = new Map<string, Promise<bigint>>();

  /**
   * Decrypts `items` with permits over `groups` (each at most 10 contracts). Zero handles are 0, repeated ones are
   * asked once, values already decrypted (on this device, by this reader) come from the cache and values another
   * call is asking for are shared: only the rest go to the relayer.
   */
  async function decryptItems(account: HDAccount, groups: Address[][], items: DecryptItem[], owner?: Address): Promise<bigint[]> {
    const out = items.map(() => 0n);
    const unique: DecryptItem[] = [];
    const keys: string[] = [];
    const slot = new Map<string, number>();
    const where = items.map((item) => {
      if (ZERO_HANDLE.test(item.handle)) return -1;
      const key = valueKey(account.address, owner, item.contract, item.handle);
      let k = slot.get(key);
      if (k === undefined) {
        slot.set(key, (k = unique.push(item) - 1));
        keys.push(key);
      }
      return k;
    });
    if (unique.length === 0) return out;
    const wallet = cache?.owner();
    const known = cache ? await cache.values(keys) : [];
    const values: (bigint | Promise<bigint> | undefined)[] = keys.map((key, k) => known[k] ?? inflight.get(key));
    const missing = keys.flatMap((_, k) => (values[k] === undefined ? [k] : []));
    if (missing.length > 0) {
      const job = (async () => {
        const fresh = await fetchValues(account, groups, missing.map((k) => unique[k]!), owner);
        await cache?.remember(missing.map((k, j) => [keys[k]!, fresh[j]!] as const), wallet);
        return fresh;
      })();
      missing.forEach((k, j) => {
        const p = job.then((fresh) => fresh[j]!);
        p.catch(() => undefined);
        values[k] = p;
        inflight.set(keys[k]!, p);
        void p.then(
          () => inflight.get(keys[k]!) === p && inflight.delete(keys[k]!),
          () => inflight.get(keys[k]!) === p && inflight.delete(keys[k]!),
        );
      });
    }
    const resolved = await Promise.all(values as (bigint | Promise<bigint>)[]);
    where.forEach((k, i) => {
      if (k >= 0) out[i] = resolved[k]!;
    });
    return out;
  }
  const ownGroups = () => chunk(contracts(), MAX_PERMIT_CONTRACTS);

  return {
    async encrypt(contract, user, values) {
      const fhevm = getEncryptor();
      await fhevm.ready;
      const { encryptedValues, inputProof } = await fhevm.encryptValues({
        values: values.map((value) => (typeof value === 'boolean' ? { type: 'ebool' as const, value } : { type: 'euint64' as const, value })) as never,
        contractAddress: contract,
        userAddress: user,
      });
      return { handles: encryptedValues as unknown as Hex[], inputProof: inputProof as Hex };
    },
    decrypt(account, contract, handles) {
      return decryptItems(account, ownGroups(), handles.map((handle) => ({ contract, handle })));
    },
    decryptMany(account, items) {
      return decryptItems(account, ownGroups(), items);
    },
    decryptAs(account, owner, contracts, contract, handles) {
      return decryptItems(account, chunk(contracts, MAX_PERMIT_CONTRACTS), handles.map((handle) => ({ contract, handle })), owner);
    },
    decryptManyAs(account, owner, contracts, items) {
      return decryptItems(account, chunk(contracts, MAX_PERMIT_CONTRACTS), items, owner);
    },
    async decryptPublic(handle) {
      const { clearValues, checkSignaturesArgs } = await getReader().decryptPublicValuesWithSignatures({ encryptedValues: [handle] });
      return { value: BigInt(clearValues[0]!.value as bigint), proof: checkSignaturesArgs.decryptionProof as Hex };
    },
    async decryptPublicMany(handles) {
      if (handles.length === 0) return [];
      const { clearValues } = await getReader().decryptPublicValuesWithSignatures({ encryptedValues: handles });
      return clearValues.map((v) => BigInt(v.value as bigint));
    },
    prewarm() {
      void getEncryptor().ready;
    },
  };
}
