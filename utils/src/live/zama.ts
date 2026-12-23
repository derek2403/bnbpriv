import { bscTestnet as fhevmBscTestnet, sepolia as fhevmSepolia } from '@fhevm/sdk/chains';
import { createFhevmClient, createFhevmDecryptClient, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { createPublicClient, custom, http, toFunctionSelector, type HDAccount, type PublicClient } from 'viem';
import { bscTestnet } from 'viem/chains';

import type { Address, Hex, KeyValueStore } from '../api.ts';
import { permitKey, valueKey, type DecryptCache } from './decryptCache.ts';
import { createPublicReads, GET_VERSION_SELECTOR, type PublicReadRules, type PublicReads } from './zamaPublic.ts';

/**
 * Zama's SDK for BNB testnet. Two clients:
 * - a decrypt client, ready in seconds, to read your own balances;
 * - an encrypt client, which first downloads Zama's public key (about 4.6 MB) and checks it on Ethereum Sepolia, to
 *   make encrypted inputs.
 * The SDK calls the global `fetch`; the apps replace it with the routed fetch before creating the core, which sends each
 * relayer request by its route class (routing.ts relayerRoute: the main account's proofs and decryptions direct in
 * Balanced, an account's through Nym, public decryption and keys direct). Its chain reads go through the clients
 * given here: the main account's batched client (route main), each other account's own client over the unbatched
 * account-route client, and the Sepolia key check on the public route (`ZamaOptions.publicFetch`).
 *
 * Fast through the mixnet, where every round trip costs a second or more:
 * - the SDK's public reads (contract versions, the KMS context, its signers and threshold, the Sepolia key check) are
 *   kept on the device for a day (live/zamaPublic.ts), so only the first page on a device makes them;
 * - the SDK makes its reads together (batchRpcCalls) rather than one after another, so they leave in one request:
 *   the per-handle ACL checks (persistAllowed) become one multicall. For the main account they ride its batched
 *   client; every other account gets a client of its own that folds only its own reads (so one request never names
 *   two of the wallet's addresses);
 * - prewarm() waits until the first decryption is done, so the key download and Sepolia check don't queue in front
 *   of the balance.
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
  /**
   * Where Zama's public chain data is kept between pages (live/zamaPublic.ts; unsealed, it names no user). Default:
   * the page's localStorage when there is one, else memory only.
   */
  store?: KeyValueStore;
  /** The public-read copy itself (tests pass one to watch it; default one over `store`). */
  publicReads?: PublicReads;
  /** Makes the encrypt client (tests pass a fake; default @fhevm/sdk's createFhevmClient with the Sepolia key check). */
  makeEncryptor?: () => Encryptor;
  /**
   * The fetch for the Sepolia key check (route public: it names nobody; direct in Balanced, Nym in Maximum). Default:
   * the global fetch.
   */
  publicFetch?: typeof fetch;
}

/** The part of @fhevm/sdk's encrypt client Zama uses. */
export type Encryptor = Pick<ReturnType<typeof createFhevmClient>, 'ready' | 'encryptValues'>;

/** prewarm(): how long after the first decryption the key download starts, and the latest it starts without one. */
export const PREWARM_AFTER_DECRYPT_MS = 2_000;
export const PREWARM_LATEST_MS = 90_000;

const SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';

/** The FHEVM host contracts' public reads on BNB testnet: all of the verifiers and ProtocolConfig, the ACL's version. */
const HOST_RULES: PublicReadRules = {
  chainId: fhevmBscTestnet.id,
  contracts: [
    { address: fhevmBscTestnet.fhevm.contracts.acl.address, selectors: [GET_VERSION_SELECTOR] },
    { address: fhevmBscTestnet.fhevm.contracts.inputVerifier.address },
    { address: fhevmBscTestnet.fhevm.contracts.kmsVerifier.address },
    ...(fhevmBscTestnet.fhevm.contracts.protocolConfig ? [{ address: fhevmBscTestnet.fhevm.contracts.protocolConfig.address }] : []),
  ],
  // The current KMS context, read right after the versions (protocol 0.14+): asked together with them.
  prefetch: fhevmBscTestnet.fhevm.contracts.protocolConfig
    ? [{ address: fhevmBscTestnet.fhevm.contracts.protocolConfig.address, data: toFunctionSelector('function getCurrentKmsContextAndEpoch()') }]
    : [],
};
/** KMSGeneration on Ethereum Sepolia, where the encryption key is checked, and that the RPC is Sepolia's. */
const SEPOLIA_RULES: PublicReadRules = {
  chainId: fhevmSepolia.id,
  contracts: fhevmSepolia.fhevm.contracts.kmsGeneration ? [{ address: fhevmSepolia.fhevm.contracts.kmsGeneration.address }] : [],
  chainIdCheck: true,
};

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

/** @fhevm/sdk's ACL check refused a handle (AclUserDecryptionError): this reader may not read it. */
export function isAclRefusal(error: unknown): boolean {
  const name = (error as { name?: unknown } | undefined)?.name;
  return typeof name === 'string' && /^Acl/.test(name);
}

/** A permit is not used in its last 5 minutes (a request may take a while through the mixnet). */
const PERMIT_MARGIN_MS = 300_000;

/**
 * `solo`: decrypting reads the ACL with the reader's address (persistAllowed), so accounts other than the main one
 * decrypt through the unbatched client, each with a multicall of its own: one-time addresses and sub-wallets must not
 * share a request with each other.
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
  const publicReads = options.publicReads ?? createPublicReads({ store: options.store });
  let encryptor: Encryptor | undefined;
  let reader: Reader | undefined;
  /** Readers of the wallet's other accounts, one each: see accountClient. */
  const soloReaders = new Map<string, Reader>();
  /** The SDK reads through these: its public reads answered from the device's copy. */
  let hostClient: PublicClient | undefined;
  const host = () => (hostClient ??= publicReads.wrap(publicClient, HOST_RULES));
  const makeEncryptor = options.makeEncryptor ?? ((): Encryptor =>
    createFhevmClient({
      chain: fhevmBscTestnet,
      publicClient: host(),
      options: {
        batchRpcCalls: true,
        // Zama publishes the fingerprint of its key on Ethereum Sepolia, so the download is checked there. Its reads
        // (public, about Zama's key alone) go out together in one JSON-RPC batch.
        keyVerification: {
          chain: fhevmSepolia,
          client: publicReads.wrap(
            createPublicClient({ transport: http(sepoliaRpcUrl ?? SEPOLIA_RPC, { batch: true, retryCount: 1, ...(options.publicFetch ? { fetchFn: options.publicFetch } : {}) }) }) as PublicClient,
            SEPOLIA_RULES,
          ),
        },
      },
    }));
  const makeReader =
    options.makeReader ?? ((client: PublicClient): Reader => createFhevmDecryptClient({ chain: fhevmBscTestnet, publicClient: client, options: { batchRpcCalls: true } }));
  const getEncryptor = () => (encryptor ??= makeEncryptor());
  const getReader = () => (reader ??= makeReader(host()));
  /**
   * A client for one of the wallet's other accounts: over the unbatched solo client, with multicall batching of its
   * own, so the reads its decryption makes together (the ACL checks, one per handle and contract) leave in one eth_call
   * naming this account alone. Another account's reads never join it (each client has its own batch).
   */
  const accountClient = (s: NonNullable<typeof solo>) =>
    publicReads.wrap(
      createPublicClient({
        chain: bscTestnet,
        transport: custom({ request: (args) => s.client.request(args as never) }, { retryCount: 0 }),
        batch: { multicall: { wait: 0 } },
      }) as PublicClient,
      HOST_RULES,
    );
  /** The reader for `account`'s own decryptions (and its permit). */
  const readerFor = (account: Address): Reader => {
    if (!solo || solo.isMain(account)) return getReader();
    const key = account.toLowerCase();
    let r = soloReaders.get(key);
    if (!r) soloReaders.set(key, (r = makeReader(accountClient(solo))));
    return r;
  };
  /**
   * Something read on an earlier page may be stale (Zama rotated its KMS signers or key): forgets the device's copy,
   * the readers (they keep what they read) and this page's permits (signed for the old context), once per failure.
   */
  let healing: Promise<void> | undefined;
  /** Counts forgetPublic() calls: a request that began before one may have used what it forgot. */
  let publicEpoch = 0;
  const forgetPublic = () =>
    (healing ??= (async () => {
      publicEpoch++;
      await publicReads.clear();
      reader = undefined;
      hostClient = undefined;
      soloReaders.clear();
      encryptor = undefined;
      permits.clear();
    })().finally(() => (healing = undefined)));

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
        const epoch = publicEpoch;
        const pending = permitFor(account, group, owner);
        let clear: Awaited<ReturnType<typeof ask>>;
        try {
          // The permit inside the try too: signing it reads the KMS context, which may be a stale copy as well.
          clear = await ask(await pending);
        } catch (e) {
          // A permit saved by an earlier page may no longer be accepted, or Zama's public data read on an earlier page
          // may be stale (e.g. Zama's signers changed): read it fresh and sign a new permit, once. Also when another
          // request forgot the stale copy while this one was using it.
          // Not when the ACL refused the handle: neither a new permit nor fresh public data changes that.
          if (isAclRefusal(e)) throw e;
          const restored = await pending.then(
            (p) => !!p.restored,
            () => false,
          );
          const stale = publicReads.fromDevice();
          if (!restored && !stale && epoch === publicEpoch) throw e;
          if (stale) await forgetPublic();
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
   * prewarm() asked for the encryption key: it starts PREWARM_AFTER_DECRYPT_MS after the first decryption is done (or
   * failed), at the latest PREWARM_LATEST_MS after prewarm(), at once on encrypt().
   */
  let warmWanted = false;
  let warmStarted = false;
  let decrypted = false;
  let warmTimer: ReturnType<typeof setTimeout> | undefined;
  const startWarm = () => {
    if (warmStarted) return;
    warmStarted = true;
    if (warmTimer) clearTimeout(warmTimer);
    // A failed start is retried by the next encrypt() (the SDK keeps no failed init).
    const failed = () => {
      warmStarted = false;
    };
    try {
      getEncryptor().ready.catch(failed);
    } catch {
      failed();
    }
  };
  const warmLater = (ms: number) => {
    if (warmStarted) return;
    if (warmTimer) clearTimeout(warmTimer);
    warmTimer = setTimeout(startWarm, ms);
    (warmTimer as { unref?: () => void }).unref?.();
  };
  const decryptDone = () => {
    if (decrypted) return;
    decrypted = true;
    if (warmWanted) warmLater(PREWARM_AFTER_DECRYPT_MS);
  };

  /**
   * Decrypts `items` with permits over `groups` (each at most 10 contracts). Zero handles are 0, repeated ones are
   * asked once, values already decrypted (on this device, by this reader) come from the cache and values another
   * call is asking for are shared: only the rest go to the relayer.
   */
  async function decryptItems(account: HDAccount, groups: Address[][], items: DecryptItem[], owner?: Address): Promise<bigint[]> {
    try {
      return await readItems(account, groups, items, owner);
    } finally {
      decryptDone();
    }
  }
  async function readItems(account: HDAccount, groups: Address[][], items: DecryptItem[], owner?: Address): Promise<bigint[]> {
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
      startWarm();
      const run = async () => {
        const fhevm = getEncryptor();
        await fhevm.ready;
        return fhevm.encryptValues({
          values: values.map((value) => (typeof value === 'boolean' ? { type: 'ebool' as const, value } : { type: 'euint64' as const, value })) as never,
          contractAddress: contract,
          userAddress: user,
        });
      };
      let out: Awaited<ReturnType<typeof run>>;
      try {
        out = await run();
      } catch (e) {
        // Zama's key or coprocessor signers checked against a copy from an earlier page: read them fresh, once.
        if (!publicReads.fromDevice()) throw e;
        await forgetPublic();
        out = await run();
      }
      return { handles: out.encryptedValues as unknown as Hex[], inputProof: out.inputProof as Hex };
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
      if (warmStarted) return;
      warmWanted = true;
      // After the first decryption (the balance) when there is one, so the key download and the Sepolia check don't
      // queue in front of it in the mixnet.
      warmLater(decrypted ? PREWARM_AFTER_DECRYPT_MS : PREWARM_LATEST_MS);
    },
  };
}
