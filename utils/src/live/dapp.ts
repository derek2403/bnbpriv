import { getAddress, isAddress, isHex, type HDAccount, type PublicClient, type TypedDataDefinition } from 'viem';

import {
  DAPP_READ_METHODS,
  type Address,
  type DappConnection,
  type DappFeeEstimate,
  type DappsApi,
  type DappSigner,
  type DappTransaction,
  type Hex,
  type KeyValueStore,
  type SubWalletsApi,
} from '../api.ts';
import { CHAIN_ID } from '../chain.ts';
import { contractName as contractNameOf, createGate, describeRaw, type Gate } from '../confirm.ts';
import type { Session } from '../keys.ts';
import type { LiveModuleDeps } from './deps.ts';
import { offerGasPrice, withUnderpricedRetry } from './gasPrice.ts';
import { createRecords } from './records.ts';

/**
 * Websites connected through the browser extension (DappsApi), live on BNB testnet. Each origin gets its own
 * sub-wallet, so a site sees only that address and never the main account. Every request is on the account route
 * (through Nym in Balanced and Maximum, never the user's own RPC outside Fast), the site's reads included, on a
 * client of its own (live/index.ts siteClient) with no
 * JSON-RPC batching and no multicall: a site's call never shares an HTTP request with the wallet's own reads.
 * Every signature passes the confirmation gate; the extension's request sheet marks its intent pre-confirmed, so
 * the user sees one sheet per website request.
 */

interface StoredDapp {
  origin: string;
  subWallet: number;
  connectedAt: number;
  /** False once disconnected: the origin keeps its sub-wallet for the next time it connects. */
  connected: boolean;
  /** The user picked one of their own accounts for the site (connect(origin, account)), rather than one made for it. */
  existing?: boolean;
  /** The account made for this site earlier (named after its host), kept while one of the user's own is connected. */
  own?: number;
}

/** A website's own account is named after its host ("app.example.com"). */
const hostOf = (origin: string) => new URL(origin).host;

/** `https://host[:port]` (or http, e.g. localhost while testing), exactly as `URL.origin` writes it. */
export function checkOrigin(origin: string): string {
  let url: URL | undefined;
  try {
    url = new URL(origin);
  } catch {
    url = undefined;
  }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== origin) throw new Error(`Not a website origin: ${origin}`);
  return origin;
}

/** The checks a site's transaction must pass before anything is signed. */
export function checkTransaction(tx: DappTransaction): { to?: Address; value: bigint; data?: Hex; gas?: bigint } {
  if (!tx || typeof tx !== 'object') throw new Error('No transaction');
  if (tx.to !== undefined && tx.to !== null && !isAddress(tx.to, { strict: false })) throw new Error('The transaction has no valid recipient');
  if (tx.value !== undefined && !isHex(tx.value)) throw new Error('The transaction value is not a hex number');
  if (tx.data !== undefined && !isHex(tx.data)) throw new Error('The transaction data is not hex');
  if (tx.gas !== undefined && !isHex(tx.gas)) throw new Error('The gas limit is not a hex number');
  return {
    to: tx.to ? getAddress(tx.to) : undefined,
    value: tx.value ? BigInt(tx.value) : 0n,
    data: tx.data && tx.data !== '0x' ? tx.data : undefined,
    gas: tx.gas ? BigInt(tx.gas) : undefined,
  };
}

/** Parses eth_signTypedData_v4's JSON and refuses data meant for another chain. */
export function parseTypedData(json: string): TypedDataDefinition {
  let data: { domain?: { chainId?: unknown }; types?: unknown; primaryType?: unknown; message?: unknown };
  try {
    data = typeof json === 'string' ? JSON.parse(json) : json;
  } catch {
    throw new Error('The data to sign is not valid JSON');
  }
  if (!data || typeof data !== 'object' || !data.types || typeof data.primaryType !== 'string' || !data.message) {
    throw new Error('The data to sign is missing its types, primary type or message');
  }
  const chainId = data.domain?.chainId;
  if (chainId !== undefined && chainId !== null && Number(chainId) !== CHAIN_ID) {
    throw new Error(`The data to sign is for chain ${String(chainId)}, not BNB Smart Chain testnet (97)`);
  }
  return data as unknown as TypedDataDefinition;
}

/**
 * personal_sign's message as viem signs it. As other wallets do, 0x… (whole bytes) is the bytes it spells; anything else
 * is signed as text, as the sheet shows it (wallet-ui/connect/ConnectRequests.tsx readableMessage).
 */
export const signableMessage = (message: string) => (isHex(message) && message.length % 2 === 0 ? { raw: message } : message);

/** No confirmation hook: everything is signed at once (tests, scripts). */
const NO_GATE = createGate({ accountOf: async (a) => ({ kind: 'other', address: a.address }) });

/** Sponsored sending (live/sponsor.ts), for an account with too little BNB to send a site's transaction itself. */
export type DappSponsor = Required<Pick<LiveModuleDeps, 'sendCalls' | 'feeFor'>>;

export function signerFor(account: HDAccount, publicClient: PublicClient, gate: Gate = NO_GATE, sponsor?: DappSponsor): DappSigner {
  const address = account.address;
  /**
   * The network's recent price with a small margin (gasPrice.ts), as every transaction the core sends. `publicClient`
   * is the site's own client (siteClient: the account route), so the read goes with the account's requests.
   */
  const gasPrice = () => offerGasPrice(publicClient);
  /** Sent by the account itself when it holds 1.5x the fee plus the value (sites that check receipt.from keep working). */
  const selfPays = (balance: bigint, value: bigint, fee: bigint) => balance >= value + (fee * 3n) / 2n;
  return {
    address,
    async estimate(tx) {
      const t = checkTransaction(tx);
      // In parallel (the site's client doesn't batch, so these are three requests at once).
      const [gas, price, balance] = await Promise.all([
        t.gas ?? publicClient.estimateGas({ account: address, to: t.to, value: t.value, data: t.data }).catch((e: unknown) => e as Error),
        gasPrice(),
        publicClient.getBalance({ address }),
      ]);
      if (gas instanceof Error) {
        const reason = (gas as { shortMessage?: string }).shortMessage ?? gas.message;
        return { gas: 0n, gasPrice: price, fee: 0n, balance, error: reason } satisfies DappFeeEstimate;
      }
      const out: DappFeeEstimate = { gas, gasPrice: price, fee: gas * price, balance };
      if (sponsor && t.to && !selfPays(balance, t.value, gas * price)) {
        const networkFee = await sponsor.feeFor(account, [{ address: t.to, data: t.data ?? '0x', value: t.value }]).catch(() => undefined);
        if (networkFee) out.networkFee = networkFee;
      }
      return out;
    },
    async sendTransaction(tx, opts) {
      const t = checkTransaction(tx);
      opts?.onProgress?.({ step: 'signing' });
      const [nonce, price, gas, balance] = await Promise.all([
        publicClient.getTransactionCount({ address, blockTag: 'pending' }),
        gasPrice(),
        t.gas ?? publicClient.estimateGas({ account: address, to: t.to, value: t.value, data: t.data }).catch((e: unknown) => e as Error),
        sponsor && t.to ? publicClient.getBalance({ address }) : 0n,
      ]);
      // Too little BNB to send it itself: SNAP! sends it as a sponsored call of the account (one sheet, fee from its
      // USDC or the gas account), and the site gets the sponsor transaction's hash.
      const fee = gas instanceof Error ? undefined : gas * price;
      if (sponsor && t.to && (fee === undefined || !selfPays(balance, t.value, fee))) {
        const r = await sponsor.sendCalls(account, [{ address: t.to, data: t.data ?? '0x', value: t.value }], opts);
        return { hash: r.hash };
      }
      if (gas instanceof Error) throw gas;
      await gate.check(account, {
        kind: 'transaction',
        contract: t.to ? { address: t.to, name: contractNameOf(t.to) } : undefined,
        ...describeRaw(t.to, t.data, address),
        value: t.value,
        fee: gas * price,
      }, opts);
      opts?.onProgress?.({ step: 'sending' });
      // A node that refuses the price as too low gets it once more at its own price (signed again, same nonce).
      const hash = await withUnderpricedRetry(publicClient, price, async (p) =>
        publicClient.sendRawTransaction({
          serializedTransaction: await account.signTransaction({ type: 'legacy', chainId: CHAIN_ID, nonce, gas, gasPrice: p, to: t.to ?? null, value: t.value, data: t.data }),
        }),
      );
      return { hash };
    },
    async signMessage(message, opts) {
      if (typeof message !== 'string') throw new Error('The message to sign must be text or hex');
      await gate.message(account, message, opts);
      return account.signMessage({ message: signableMessage(message) });
    },
    async signTypedData(json, opts) {
      const data = parseTypedData(json);
      await gate.typedData(account, data, opts);
      return account.signTypedData(data);
    },
  };
}

export interface DappDeps {
  publicClient: PublicClient;
  session: () => Session;
  /** The store the wallet's records use; the connections are one more record in it (encrypted at rest). */
  store: KeyValueStore;
  subWallets: Pick<SubWalletsApi, 'create'>;
  /** The confirmation gate (live/index.ts); none means sign at once. */
  gate?: Gate;
  /** Sponsored sending, for an account with too little BNB for a site's transaction (live/sponsor.ts). */
  sponsor?: DappSponsor;
}

export function createDapps({ publicClient, session, store, subWallets, gate, sponsor }: DappDeps): DappsApi {
  const records = createRecords(store, session);
  const load = () => records.load<StoredDapp[]>('dapps', []);
  /** Addresses derived so far, per wallet and index: deriving one takes a moment. */
  const addresses = new Map<string, Address>();
  const addressOf = (index: number) => {
    const s = session();
    const key = `${s.main.address}:${index}`;
    let a = addresses.get(key);
    if (!a) addresses.set(key, (a = s.subWallet(index).address));
    return a;
  };
  const accounts = () => records.load<{ index: number; label: string }[]>('subwallets', []);
  const toConnection = (d: StoredDapp, list: readonly { index: number; label: string }[]): DappConnection => ({
    origin: d.origin,
    subWallet: d.subWallet,
    label: list.find((r) => r.index === d.subWallet)?.label ?? hostOf(d.origin),
    address: addressOf(d.subWallet),
    connectedAt: d.connectedAt,
  });
  /** Connecting runs one at a time, so two requests from one site can't make it two sub-wallets. */
  let queue: Promise<unknown> = Promise.resolve();

  return {
    async connections() {
      const [list, names] = await Promise.all([load(), accounts()]);
      return list.filter((d) => d.connected).sort((a, b) => b.connectedAt - a.connectedAt).map((d) => toConnection(d, names));
    },
    connect(origin, account) {
      checkOrigin(origin);
      const run = queue.then(async () => {
        let entry: StoredDapp;
        const known = (await load()).find((d) => d.origin === origin);
        // The account made for this site earlier, if any (kept while one of the user's own accounts is connected).
        const siteOwn = known && !known.existing ? known.subWallet : known?.own;
        if (account === 'new') {
          // "A new account for this site": always a new one, kept as the site's own from now on.
          entry = { origin, subWallet: (await subWallets.create(hostOf(origin), 'other')).index, connectedAt: Date.now(), connected: true };
        } else if (account !== undefined) {
          // One of the user's own accounts, picked for this site: remembered for the origin.
          if (!Number.isInteger(account) || account < 0 || !(await accounts()).some((r) => r.index === account)) throw new Error(`No account ${account}`);
          entry =
            account === siteOwn
              ? { origin, subWallet: account, connectedAt: Date.now(), connected: true }
              : { origin, subWallet: account, connectedAt: Date.now(), connected: true, existing: true, ...(siteOwn !== undefined ? { own: siteOwn } : {}) };
        } else {
          // The site's own account: the one made for it earlier, else a new one. Never an account of the user's picked
          // for it before (the sheet's "A new account for this site" must not keep linking it).
          entry = { origin, subWallet: siteOwn ?? (await subWallets.create(hostOf(origin), 'other')).index, connectedAt: Date.now(), connected: true };
        }
        await records.update<StoredDapp[]>('dapps', [], (list) => [entry, ...list.filter((d) => d.origin !== origin)]);
        return toConnection(entry, await accounts());
      });
      queue = run.catch(() => undefined);
      return run;
    },
    async disconnect(origin) {
      await records.update<StoredDapp[]>('dapps', [], (list) => list.map((d) => (d.origin === origin ? { ...d, connected: false } : d)));
    },
    async lookup(origin) {
      const d = (await load()).find((x) => x.origin === origin);
      return d && toConnection(d, await accounts());
    },
    signer(index) {
      if (!Number.isInteger(index) || index < 0) throw new Error('No such account');
      return signerFor(session().subWallet(index), publicClient, gate, sponsor);
    },
    async rpc(method, params) {
      if (!DAPP_READ_METHODS.includes(method)) throw new Error(`${method} is not a read the wallet makes for websites`);
      return publicClient.request({ method, params } as never);
    },
  };
}
