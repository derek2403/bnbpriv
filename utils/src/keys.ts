import { scryptAsync } from '@noble/hashes/scrypt.js';
import { validateMnemonic } from '@scure/bip39';
import { bytesToHex, concat, hexToBytes, keccak256, toBytes, type HDAccount } from 'viem';
import { english, generateMnemonic, mnemonicToAccount } from 'viem/accounts';

import {
  LockedError,
  NoWalletError,
  WrongPasscodeError,
  type Address,
  type Hex,
  type KeysApi,
  type KeyValueStore,
} from './api.ts';
import { BRANCH } from './chain.ts';

/**
 * Keys. One BIP-39 recovery phrase; every address is a BIP-44 child of it (docs/ARCHITECTURE.md, section 5):
 *   main account   m/44'/60'/0'/0/0
 *   sub-wallet i   m/44'/60'/1'/0/i
 *   receive i      m/44'/60'/2'/0/i
 *   relay voucher secrets come from m/44'/60'/3'/0/i (never used as an address)
 *
 * At rest the phrase is encrypted with AES-256-GCM under a key derived from the passcode with scrypt.
 * A short passcode can be brute-forced offline by someone who copies the device's storage, so new passcodes need
 * at least MIN_PASSCODE characters (unlock still accepts an older, shorter one).
 */

const STORE_KEY = 'snap:wallet';
/** A remembered session: the phrase sealed with a random key the app holds, and when it stops working. */
const SESSION_KEY = 'snap:wallet:session';
interface StoredSession {
  v: 1;
  address: Address;
  until: number;
  iv: Hex;
  data: Hex;
}
export const MIN_PASSCODE = 8;
const SCRYPT: ScryptParams = { N: 2 ** 17, r: 8, p: 1 };

interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

/** A copy backed by a plain ArrayBuffer, as WebCrypto's types require. */
const buf = (u: Uint8Array) => new Uint8Array(u);

interface StoredWallet {
  v: 1;
  address: Address;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: Hex };
  cipher: { name: 'AES-GCM'; iv: Hex; data: Hex };
}

export type Branch = keyof typeof BRANCH;

/** Which branch and index each derived account is, so the confirmation sheet can say who signs without deriving again. */
const roles = new WeakMap<object, { branch: Branch; index: number }>();

/** The account at `branch`/`index` of a phrase. */
export function deriveAccount(phrase: string, branch: Branch, index = 0): HDAccount {
  const account = mnemonicToAccount(phrase, { accountIndex: BRANCH[branch], addressIndex: index });
  roles.set(account, { branch, index });
  return account;
}

/** The branch and index of an account from deriveAccount; undefined for any other account. */
export const roleOf = (account: object) => roles.get(account);

/**
 * The relay voucher secret for deposit `index`: 64 bits, never zero, recoverable from the phrase.
 * Derived from a private key on the voucher branch, so it can't be computed from any public address.
 */
export function voucherSecret(phrase: string, index: number): bigint {
  const key = deriveAccount(phrase, 'voucher', index).getHdKey().privateKey;
  if (!key) throw new Error('No private key');
  const digest = keccak256(concat([toBytes('snap-relay-voucher'), key]));
  const secret = BigInt(digest) & ((1n << 64n) - 1n);
  return secret === 0n ? 1n : secret;
}

export function isValidPhrase(phrase: string): boolean {
  return validateMnemonic(normalizePhrase(phrase), english);
}

function checkPasscode(passcode: string) {
  if (passcode.normalize('NFKC').length < MIN_PASSCODE) {
    throw new Error(`Choose a passcode of at least ${MIN_PASSCODE} characters`);
  }
}

function normalizePhrase(phrase: string): string {
  return phrase.trim().toLowerCase().split(/\s+/).join(' ');
}

async function deriveKey(passcode: string, salt: Uint8Array, kdf: ScryptParams = SCRYPT): Promise<CryptoKey> {
  const raw = await scryptAsync(new TextEncoder().encode(passcode.normalize('NFKC')), salt, {
    N: kdf.N, r: kdf.r, p: kdf.p, dkLen: 32,
  });
  return crypto.subtle.importKey('raw', buf(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function seal(phrase: string, passcode: string, address: Address): Promise<StoredWallet> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passcode, salt);
  const data = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: buf(toBytes(address)) }, key, new TextEncoder().encode(phrase)),
  );
  return {
    v: 1,
    address,
    kdf: { name: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: bytesToHex(salt) },
    cipher: { name: 'AES-GCM', iv: bytesToHex(iv), data: bytesToHex(data) },
  };
}

async function open(stored: StoredWallet, passcode: string): Promise<string> {
  const key = await deriveKey(passcode, hexToBytes(stored.kdf.salt), { N: stored.kdf.N, r: stored.kdf.r, p: stored.kdf.p });
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: buf(hexToBytes(stored.cipher.iv)), additionalData: buf(toBytes(stored.address)) },
      key,
      buf(hexToBytes(stored.cipher.data)),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new WrongPasscodeError();
  }
}

/** A store that lives only in memory (tests, mock mode). */
export function memoryStore(): KeyValueStore {
  const map = new Map<string, string>();
  return {
    get: async (k) => map.get(k) ?? null,
    set: async (k, v) => void map.set(k, v),
    delete: async (k) => void map.delete(k),
  };
}

/** The unlocked wallet, for the rest of the core. Never hand this to the UI. */
export interface Session {
  phrase: string;
  main: HDAccount;
  subWallet(index: number): HDAccount;
  receive(index: number): HDAccount;
  voucherSecret(index: number): bigint;
}

export function createKeys(store: KeyValueStore): KeysApi & { session(): Session; storedAddress(): Promise<Address | null> } {
  let session: Session | null = null;

  const start = (phrase: string): Session => ({
    phrase,
    main: deriveAccount(phrase, 'main'),
    subWallet: (i) => deriveAccount(phrase, 'subWallet', i),
    receive: (i) => deriveAccount(phrase, 'receive', i),
    voucherSecret: (i) => voucherSecret(phrase, i),
  });
  const load = async (): Promise<StoredWallet> => {
    const raw = await store.get(STORE_KEY);
    if (!raw) throw new NoWalletError();
    return JSON.parse(raw) as StoredWallet;
  };
  const save = async (phrase: string, passcode: string) => {
    checkPasscode(passcode);
    const s = start(phrase);
    await store.set(STORE_KEY, JSON.stringify(await seal(phrase, passcode, s.main.address)));
    session = s;
    return s.main.address;
  };

  /** Creating or restoring over a stored wallet would lose it if its phrase wasn't backed up: forget() it first. */
  const assertNoWallet = async () => {
    if ((await store.get(STORE_KEY)) !== null) {
      throw new Error('A wallet is already stored on this device. Make sure its recovery phrase is backed up, remove it with forget(), then try again');
    }
  };

  return {
    hasWallet: async () => (await store.get(STORE_KEY)) !== null,
    async create(passcode) {
      checkPasscode(passcode);
      await assertNoWallet();
      const phrase = generateMnemonic(english);
      return { phrase, address: await save(phrase, passcode) };
    },
    async restore(phrase, passcode) {
      checkPasscode(passcode);
      const normalized = normalizePhrase(phrase);
      if (!isValidPhrase(normalized)) throw new Error('That recovery phrase is not valid');
      await assertNoWallet();
      return { address: await save(normalized, passcode) };
    },
    async unlock(passcode) {
      session = start(await open(await load(), passcode));
      return { address: session.main.address };
    },
    lock() {
      session = null;
      void store.delete(SESSION_KEY);
    },
    isUnlocked: () => session !== null,
    address() {
      if (!session) throw new LockedError();
      return session.main.address;
    },
    async revealPhrase(passcode) {
      return open(await load(), passcode);
    },
    async revealPrivateKey(passcode, account) {
      const phrase = await open(await load(), passcode);
      // Only addresses the user holds: never the voucher branch, whose first key also seals the local records.
      const known = account.kind === 'main' || ((account.kind === 'subWallet' || account.kind === 'receive') && Number.isInteger(account.index) && account.index >= 0);
      if (!known) throw new Error('No such account');
      const key = (account.kind === 'main' ? deriveAccount(phrase, 'main') : deriveAccount(phrase, account.kind, account.index)).getHdKey().privateKey;
      if (!key) throw new Error('No private key');
      return bytesToHex(key);
    },
    async changePasscode(oldPasscode, newPasscode) {
      checkPasscode(newPasscode);
      const phrase = await open(await load(), oldPasscode);
      await save(phrase, newPasscode);
    },
    async forget() {
      await store.delete(STORE_KEY);
      await store.delete(SESSION_KEY);
      session = null;
    },
    async rememberSession(ms) {
      if (!session) throw new LockedError();
      if (!(ms > 0)) throw new Error('Choose how long to stay unlocked');
      const raw = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
      const address = session.main.address;
      const data = new Uint8Array(
        await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: buf(toBytes(address)) }, key, new TextEncoder().encode(session.phrase)),
      );
      const stored: StoredSession = { v: 1, address, until: Date.now() + ms, iv: bytesToHex(iv), data: bytesToHex(data) };
      await store.set(SESSION_KEY, JSON.stringify(stored));
      return bytesToHex(raw);
    },
    async resumeSession(token) {
      const raw = await store.get(SESSION_KEY);
      if (!raw) return null;
      const stored = JSON.parse(raw) as StoredSession;
      const wallet = await store.get(STORE_KEY);
      const drop = async () => {
        await store.delete(SESSION_KEY);
        return null;
      };
      if (Date.now() > stored.until || !wallet || (JSON.parse(wallet) as StoredWallet).address !== stored.address) return drop();
      try {
        const key = await crypto.subtle.importKey('raw', buf(hexToBytes(token as Hex)), 'AES-GCM', false, ['decrypt']);
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: buf(hexToBytes(stored.iv)), additionalData: buf(toBytes(stored.address)) },
          key,
          buf(hexToBytes(stored.data)),
        );
        session = start(new TextDecoder().decode(plain));
        return { address: session.main.address };
      } catch {
        return drop();
      }
    },
    async extendSession(ms) {
      const raw = await store.get(SESSION_KEY);
      if (!raw || !(ms > 0)) return;
      const stored = JSON.parse(raw) as StoredSession;
      await store.set(SESSION_KEY, JSON.stringify({ ...stored, until: Date.now() + ms }));
    },
    async forgetSession() {
      await store.delete(SESSION_KEY);
    },
    session() {
      if (!session) throw new LockedError();
      return session;
    },
    /** The stored wallet's main address, readable while locked (forget() uses it to find the wallet's records). */
    async storedAddress() {
      const raw = await store.get(STORE_KEY);
      return raw ? (JSON.parse(raw) as StoredWallet).address : null;
    },
  };
}
