import { bscTestnet as fhevmBscTestnet, sepolia as fhevmSepolia } from "@fhevm/sdk/chains";
import { createFhevmClient, createFhevmDecryptClient, setFhevmRuntimeConfig } from "@fhevm/sdk/viem";
import { createFhevmCleartextClient } from "@fhevm/sdk/viem/cleartext";
import { getPublicClient } from "wagmi/actions";
import { createPublicClient, http, type Address, type Hex, type PublicClient, type WalletClient } from "viem";

import { chainId, deployment, isLocal } from "./deployment";
import { config } from "./wagmi";

const PERMIT_SECONDS = 7 * 24 * 3600;
const CONTRACTS = [deployment.exchange, deployment.confidentialUsd];

const getViemClient = () => getPublicClient(config) as unknown as PublicClient;

function createEncryptor() {
  setFhevmRuntimeConfig({});
  if (isLocal) return createFhevmCleartextClient({ chain: deployment.fhevmChain!, publicClient: getViemClient() });
  return createFhevmClient({
    chain: fhevmBscTestnet,
    publicClient: getViemClient(),
    options: {
      // Zama publishes the fingerprint of its encryption key on Ethereum, so it is checked there.
      keyVerification: {
        chain: fhevmSepolia,
        client: createPublicClient({
          transport: http(process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com"),
        }) as PublicClient,
      },
    },
  });
}

// Encrypting needs Zama's public key, a large download. Decrypting does not, so it has its own client
// and a trader can read their balances without waiting for that key.
function createReader() {
  if (isLocal) return getEncryptor();
  setFhevmRuntimeConfig({});
  return createFhevmDecryptClient({ chain: fhevmBscTestnet, publicClient: getViemClient() });
}

let encryptor: ReturnType<typeof createEncryptor> | undefined;
let reader: ReturnType<typeof createReader> | undefined;
export const getEncryptor = () => (encryptor ??= createEncryptor());
const getReader = () => (reader ??= createReader());
type Reader = ReturnType<typeof createReader>;

type Input = { type: "euint64"; value: bigint } | { type: "ebool"; value: boolean };

/** Encrypts values in the browser, bound to one contract and one sender. */
export async function encrypt(contractAddress: Address, userAddress: Address, values: Input[]) {
  const { encryptedValues, inputProof } = await getEncryptor().encryptValues({ values, contractAddress, userAddress });
  return { handles: encryptedValues as unknown as readonly Hex[], inputProof };
}

// --- Reading your own values -------------------------------------------------------------------
// The trader signs one permit. It is kept for the browser session only, together with the key that
// Zama's network encrypts its answers to.

export type Permit = {
  keyPair: Awaited<ReturnType<Reader["generateTransportKeyPair"]>>;
  signed: Awaited<ReturnType<Reader["signDecryptionPermit"]>>;
};

const storageKey = (user: Address) => `blindspot.permit.${chainId}.${deployment.exchange}.${user.toLowerCase()}`;
const toJson = (value: unknown) =>
  JSON.stringify(value, (_, v: unknown) => (typeof v === "bigint" ? { $bigint: v.toString() } : v));
const fromJson = (text: string) =>
  JSON.parse(text, (_, v: unknown) =>
    v && typeof v === "object" && "$bigint" in v ? BigInt((v as { $bigint: string }).$bigint) : v,
  );

export async function signPermit(user: Address, signer: WalletClient): Promise<Permit> {
  const fhevm = getReader();
  const keyPair = await fhevm.generateTransportKeyPair();
  const signed = await fhevm.signDecryptionPermit({
    contractAddresses: CONTRACTS,
    // A little in the past, so that a fast local clock does not make the permit "not valid yet".
    startTimestamp: Math.floor(Date.now() / 1000) - 60,
    durationSeconds: PERMIT_SECONDS,
    signerAddress: user,
    signer,
    transportKeyPair: keyPair,
  });
  sessionStorage.setItem(
    storageKey(user),
    toJson({
      expiresAt: Date.now() + (PERMIT_SECONDS - 120) * 1000,
      keyPair: await fhevm.serializeTransportKeyPair({ transportKeyPair: keyPair }),
      signed: await fhevm.serializeSignedDecryptionPermit({ signedPermit: signed }),
    }),
  );
  return { keyPair, signed };
}

export async function restorePermit(user: Address): Promise<Permit | null> {
  const text = sessionStorage.getItem(storageKey(user));
  if (!text) return null;
  try {
    const saved = fromJson(text);
    if (saved.expiresAt < Date.now()) throw new Error("expired");
    const fhevm = getReader();
    const keyPair = (await fhevm.parseTransportKeyPair(saved.keyPair)) as Permit["keyPair"];
    const signed = await fhevm.parseSignedDecryptionPermit({ serializedPermit: saved.signed, transportKeyPair: keyPair });
    return { keyPair, signed };
  } catch {
    forgetPermit(user);
    return null;
  }
}

export const forgetPermit = (user: Address) => sessionStorage.removeItem(storageKey(user));

export async function decryptOwn(permit: Permit, contractAddress: Address, handles: readonly Hex[]) {
  const values = await getReader().decryptValues({
    encryptedValues: handles,
    contractAddress,
    transportKeyPair: permit.keyPair,
    signedPermit: permit.signed,
  });
  return values.map((v) => v.value as bigint | boolean);
}

export const decryptPublic = (handle: Hex) =>
  getReader().decryptPublicValuesWithSignatures({ encryptedValues: [handle] });
