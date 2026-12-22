import { concat, keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import type { ActionOptions } from '../api.ts';
import { inPublic } from '../confirm.ts';
import type { LiveModuleDeps } from '../live/deps.ts';
import { createFunding } from './funding.ts';
import { MAIN_ACCOUNT, ProtocolHttpError, type FundingDeps, type JsonRequest, type ProtocolContext, type ProtocolKey } from './types.ts';

/**
 * The live context each protocol adapter gets: the sub-wallet's key never leaves the core, every send goes through
 * the core's write() (simulate, confirmation hook, 2x gas price, unbatched transport for sub-wallets), every read
 * naming a sub-wallet through the unbatched client, every HTTP request through the routed fetch (Nym in the apps).
 * MAIN_ACCOUNT (-1) acts as the main account (main-account mode, types.ts): same sends and sheets, from the main key.
 */
/**
 * `used(i)`: called once an action signed anything as account `i` (a transaction, a signature, an API action the user
 * confirmed), so the core records the app in SubWallet.apps. Not called for reads, nor for the main account.
 */
export function createProtocolContext(d: LiveModuleDeps, key: ProtocolKey, funding: FundingDeps, used?: (i: number) => void): ProtocolContext {
  const account = (i: number) => {
    if (i === MAIN_ACCOUNT) return d.session().main;
    if (!Number.isInteger(i) || i < 0) throw new Error('No such sub-wallet');
    return d.session().subWallet(i);
  };
  const { ensureFunds, planFunding } = createFunding(funding);
  const mark = async <T>(i: number, p: Promise<T>): Promise<T> => {
    const v = await p;
    if (i >= 0) used?.(i);
    return v;
  };
  /** Main-account mode: the sheet marks the main account public (SigningAccount.public). */
  const as = (i: number, opts?: ActionOptions) => (i === MAIN_ACCOUNT ? inPublic(opts) : opts);

  /** One agent key per wallet, protocol and sub-wallet (or the main account): keccak of a tag and that account's private key. */
  const agents = new Map<string, ReturnType<typeof privateKeyToAccount>>();
  const agent = (i: number) => {
    const sub = account(i);
    const id = `${d.session().main.address}:${key}:${i}`;
    let a = agents.get(id);
    if (!a) {
      const secret = sub.getHdKey().privateKey;
      if (!secret) throw new Error('No private key');
      a = privateKeyToAccount(keccak256(concat([toBytes(`snap-protocol-agent:${key}`), secret])));
      agents.set(id, a);
    }
    return a;
  };

  async function json<T>(url: string, r: JsonRequest = {}): Promise<T> {
    const timeout = AbortSignal.timeout(r.timeoutMs ?? 60_000);
    const signal = r.signal ? AbortSignal.any([r.signal, timeout]) : timeout;
    const raw = r.body;
    const isText = typeof raw === 'string' || raw instanceof URLSearchParams;
    const headers: Record<string, string> = { accept: 'application/json', ...(raw !== undefined && !isText ? { 'content-type': 'application/json' } : {}), ...r.headers };
    const res = await d.fetch(url, {
      method: r.method ?? (raw === undefined ? 'GET' : 'POST'),
      headers,
      body: raw === undefined ? undefined : isText ? (raw as string | URLSearchParams) : JSON.stringify(raw, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
      signal,
      // No cookies or referrer: the protocol sees the request, not the wallet's origin.
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {}
    if (!res.ok) {
      // Some APIs (Aster's management calls) answer {"error": "..."} with no msg or message.
      const b = body && typeof body === 'object' ? (body as { msg?: unknown; message?: unknown; error?: unknown }) : undefined;
      const text = b?.msg ?? b?.message ?? (typeof b?.error === 'string' ? b.error : undefined);
      const msg = (text != null ? String(text) : '') || `HTTP ${res.status}`;
      throw new ProtocolHttpError(res.status, body, msg);
    }
    return body as T;
  }

  return {
    autoGas: () => d.autoGas?.() ?? false,
    key,
    client: d.soloClient,
    sharedClient: d.publicClient,
    address: (i) => account(i).address,
    send: (i, call, opts) => mark(i, d.write(account(i), call, as(i, opts))),
    async signTypedData(i, def, opts, extra) {
      const a = account(i);
      await d.gate.typedData(a, def, as(i, opts), extra);
      return mark(i, a.signTypedData(def));
    },
    async signMessage(i, message, opts) {
      const a = account(i);
      await d.gate.message(a, message, as(i, opts));
      return mark(i, a.signMessage({ message }));
    },
    agent,
    async signTypedDataAsAgent(i, def, opts, extra) {
      const a = agent(i);
      // Shown as the sub-wallet's (or the main account's): the agent only ever acts for it.
      const whose = i === MAIN_ACCOUNT ? 'your main account' : 'this sub-wallet';
      await d.gate.typedData(account(i), def, as(i, opts), { ...extra, notes: [`Signed by ${whose}'s ${key} trading key ${a.address}, which holds no funds.`, ...(extra?.notes ?? [])] });
      return mark(i, a.signTypedData(def));
    },
    confirm: (i, draft, opts) => mark(i, d.gate.check(account(i), draft, as(i, opts))),
    fetch: d.fetch,
    json,
    ensureFunds,
    planFunding,
    store: {
      async load<T>(name: string, fallback: T) {
        const all = await d.records.load<Record<string, Record<string, unknown>>>('protocols', {});
        return (all[key]?.[name] as T | undefined) ?? fallback;
      },
      async update<T>(name: string, fallback: T, change: (value: T) => T) {
        let out: T = fallback;
        await d.records.update<Record<string, Record<string, unknown>>>('protocols', {}, (all) => {
          out = change((all[key]?.[name] as T | undefined) ?? fallback);
          return { ...all, [key]: { ...all[key], [name]: out } };
        });
        return out;
      },
    },
  };
}
