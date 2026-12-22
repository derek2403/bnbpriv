import { bscTestnet as fhevmBscTestnet, sepolia as fhevmSepolia } from '@fhevm/sdk/chains';
import { createFhevmClient, createFhevmDecryptClient, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { createPublicClient, http, type HDAccount, type PublicClient } from 'viem';

import type { Address, Hex } from '../api.ts';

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

/**
 * `solo`: decrypting reads the ACL with the reader's address (persistAllowed), so accounts other than the main one
 * decrypt through an unbatched client: one-time addresses and sub-wallets must not share a request with each other.
 */
export function createZama(
  publicClient: PublicClient,
  contracts: () => Address[],
  sepoliaRpcUrl?: string,
  solo?: { client: PublicClient; isMain: (address: Address) => boolean },
): Zama {
  setFhevmRuntimeConfig({});
  let encryptor: ReturnType<typeof makeEncryptor> | undefined;
  let reader: ReturnType<typeof makeReader> | undefined;
  let soloReader: ReturnType<typeof makeReader> | undefined;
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
  const makeReader = (client: PublicClient = publicClient) => createFhevmDecryptClient({ chain: fhevmBscTestnet, publicClient: client });
  const getEncryptor = () => (encryptor ??= makeEncryptor());
  const getReader = () => (reader ??= makeReader());
  /** The reader for `account`'s own decryptions (and its permit). */
  const readerFor = (account: Address) => (solo && !solo.isMain(account) ? (soloReader ??= makeReader(solo.client)) : getReader());

  type Reader = ReturnType<typeof makeReader>;
  type Permit = { keyPair: Awaited<ReturnType<Reader['generateTransportKeyPair']>>; signed: Awaited<ReturnType<Reader['signDecryptionPermit']>> };
  const permits = new Map<string, { permit: Promise<Permit>; expires: number }>();

  /**
   * `account`'s permit for one group of at most 10 contracts (its own values, or with `owner` the values `owner`
   * gave it access to). Signed once and shared by calls made together; a permit that failed is not kept.
   */
  function permitFor(account: HDAccount, group: Address[], owner?: Address): Promise<Permit> {
    const key = `${account.address}:${owner ?? ''}:${group.map((c) => c.toLowerCase()).sort().join(',')}`.toLowerCase();
    const cached = permits.get(key);
    if (cached && cached.expires > Date.now()) return cached.permit;
    const permit = (async (): Promise<Permit> => {
      const fhevm = readerFor(account.address);
      const keyPair = await fhevm.generateTransportKeyPair();
      const signed = await fhevm.signDecryptionPermit({
        contractAddresses: group,
        // A little in the past, so a fast local clock doesn't make the permit "not valid yet".
        startTimestamp: Math.floor(Date.now() / 1000) - 60,
        durationSeconds: PERMIT_SECONDS,
        signerAddress: account.address,
        signer: { signTypedData: (p: Parameters<HDAccount['signTypedData']>[0]) => account.signTypedData(p) },
        transportKeyPair: keyPair,
        ...(owner ? { delegatorAddress: owner } : {}),
      });
      return { keyPair, signed };
    })();
    permits.set(key, { permit, expires: Date.now() + (PERMIT_SECONDS - 300) * 1000 });
    permit.catch(() => {
      if (permits.get(key)?.permit === permit) permits.delete(key);
    });
    return permit;
  }

  /**
   * Decrypts `items` with permits over `groups` (each at most 10 contracts): one request per group and per 2048
   * bits, all at once. Zero handles are 0 and repeated ones are asked once.
   */
  async function decryptItems(account: HDAccount, groups: Address[][], items: DecryptItem[], owner?: Address): Promise<bigint[]> {
    const out = items.map(() => 0n);
    const unique: DecryptItem[] = [];
    const slot = new Map<string, number>();
    const where = items.map((item) => {
      if (ZERO_HANDLE.test(item.handle)) return -1;
      const key = `${item.contract.toLowerCase()}:${item.handle.toLowerCase()}`;
      let k = slot.get(key);
      if (k === undefined) slot.set(key, (k = unique.push(item) - 1));
      return k;
    });
    if (unique.length === 0) return out;
    const values: bigint[] = [];
    await Promise.all(
      planRequests(unique, groups).map(async ({ group, indexes }) => {
        const permit = await permitFor(account, group, owner);
        const clear = await readerFor(account.address).decryptValuesFromPairs({
          pairs: indexes.map((k) => ({ encryptedValue: unique[k]!.handle, contractAddress: unique[k]!.contract })),
          transportKeyPair: permit.keyPair,
          signedPermit: permit.signed,
        });
        indexes.forEach((k, j) => (values[k] = BigInt(clear[j]!.value as bigint)));
      }),
    );
    where.forEach((k, i) => {
      if (k >= 0) out[i] = values[k]!;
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
