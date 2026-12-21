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
  decryptPublic(handle: Hex): Promise<{ value: bigint; proof: Hex }>;
  /** Starts the slow key download early (call when the app opens). */
  prewarm(): void;
}

const PERMIT_SECONDS = 86_400; // Zama permits run in whole days

export function createZama(publicClient: PublicClient, contracts: () => Address[], sepoliaRpcUrl?: string): Zama {
  setFhevmRuntimeConfig({});
  let encryptor: ReturnType<typeof makeEncryptor> | undefined;
  let reader: ReturnType<typeof makeReader> | undefined;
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
  const makeReader = () => createFhevmDecryptClient({ chain: fhevmBscTestnet, publicClient });
  const getEncryptor = () => (encryptor ??= makeEncryptor());
  const getReader = () => (reader ??= makeReader());

  type Reader = ReturnType<typeof makeReader>;
  const permits = new Map<string, { keyPair: Awaited<ReturnType<Reader['generateTransportKeyPair']>>; signed: Awaited<ReturnType<Reader['signDecryptionPermit']>>; expires: number }>();

  async function permitFor(account: HDAccount) {
    const cached = permits.get(account.address);
    if (cached && cached.expires > Date.now()) return cached;
    const fhevm = getReader();
    const keyPair = await fhevm.generateTransportKeyPair();
    const signed = await fhevm.signDecryptionPermit({
      contractAddresses: contracts(),
      // A little in the past, so a fast local clock doesn't make the permit "not valid yet".
      startTimestamp: Math.floor(Date.now() / 1000) - 60,
      durationSeconds: PERMIT_SECONDS,
      signerAddress: account.address,
      signer: { signTypedData: (p: Parameters<HDAccount['signTypedData']>[0]) => account.signTypedData(p) },
      transportKeyPair: keyPair,
    });
    const permit = { keyPair, signed, expires: Date.now() + (PERMIT_SECONDS - 300) * 1000 };
    permits.set(account.address, permit);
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
      const values = await getReader().decryptValues({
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
    prewarm() {
      void getEncryptor().ready;
    },
  };
}
