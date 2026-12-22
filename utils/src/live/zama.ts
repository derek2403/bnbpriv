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
  /** Decrypts handles of `contract` that `account` may read. Signs one permit per session for `contracts`. */
  decrypt(account: HDAccount, contract: Address, handles: Hex[]): Promise<bigint[]>;
  /**
   * Decrypts handles of `contract` that belong to `owner`, who gave `account` read access in Zama's ACL
   * (delegateForUserDecryption). Signs one delegated permit per (account, owner, contracts); `contracts` must all be
   * covered by the owner's grant.
   */
  decryptAs(account: HDAccount, owner: Address, contracts: Address[], contract: Address, handles: Hex[]): Promise<bigint[]>;
  decryptPublic(handle: Hex): Promise<{ value: bigint; proof: Hex }>;
  /** Public decryption of several handles in one request (no proof), e.g. amounts anyone may read. */
  decryptPublicMany(handles: Hex[]): Promise<bigint[]>;
  /** Starts the slow key download early (call when the app opens). */
  prewarm(): void;
}

const PERMIT_SECONDS = 86_400; // Zama permits run in whole days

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
  const permits = new Map<string, { keyPair: Awaited<ReturnType<Reader['generateTransportKeyPair']>>; signed: Awaited<ReturnType<Reader['signDecryptionPermit']>>; expires: number }>();

  /** The account's own permit, or with `delegated` one to read another account's values it was given access to. */
  async function permitFor(account: HDAccount, delegated?: { owner: Address; contracts: Address[] }) {
    const key = delegated ? `${account.address}:${delegated.owner}:${[...delegated.contracts].map((c) => c.toLowerCase()).sort().join(',')}`.toLowerCase() : account.address;
    const cached = permits.get(key);
    if (cached && cached.expires > Date.now()) return cached;
    const fhevm = readerFor(account.address);
    const keyPair = await fhevm.generateTransportKeyPair();
    const signed = await fhevm.signDecryptionPermit({
      contractAddresses: delegated ? delegated.contracts : contracts(),
      // A little in the past, so a fast local clock doesn't make the permit "not valid yet".
      startTimestamp: Math.floor(Date.now() / 1000) - 60,
      durationSeconds: PERMIT_SECONDS,
      signerAddress: account.address,
      signer: { signTypedData: (p: Parameters<HDAccount['signTypedData']>[0]) => account.signTypedData(p) },
      transportKeyPair: keyPair,
      ...(delegated ? { delegatorAddress: delegated.owner } : {}),
    });
    const permit = { keyPair, signed, expires: Date.now() + (PERMIT_SECONDS - 300) * 1000 };
    permits.set(key, permit);
    return permit;
  }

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
    async decrypt(account, contract, handles) {
      if (handles.length === 0) return [];
      const permit = await permitFor(account);
      const values = await readerFor(account.address).decryptValues({
        encryptedValues: handles,
        contractAddress: contract,
        transportKeyPair: permit.keyPair,
        signedPermit: permit.signed,
      });
      return values.map((v) => BigInt(v.value as bigint));
    },
    async decryptAs(account, owner, contracts, contract, handles) {
      if (handles.length === 0) return [];
      const permit = await permitFor(account, { owner, contracts });
      const values = await readerFor(account.address).decryptValues({
        encryptedValues: handles,
        contractAddress: contract,
        transportKeyPair: permit.keyPair,
        signedPermit: permit.signed,
      });
      return values.map((v) => BigInt(v.value as bigint));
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
