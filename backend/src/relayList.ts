// The relays the backend serves: one per token (or more), read from utils/src/generated/relays-97.json when the
// multi-relay deploy wrote one, merged with the USDC relay of utils/src/generated/deployment-97.json. Nothing here
// touches the chain or the keeper's key, so scripts/relays-dry-run.ts runs it as is.
//
// relays-97.json may be shaped as { relays: { USDC: {...}, BNB: {...} } }, { relays: [{ symbol: 'USDC', ... }] },
// or like deployment-97.json ({ relay: { USDC: {...} } }). Each entry:
//   address       the SnapRelay (required)
//   bucketSize    deposits per bucket, 2..40 (required)
//   submitter     who may send withdrawFor (the keeper); optional
//   token         the relay's confidential token; optional (read on-chain when missing)
//   underlying, decimals                      optional, informative
//   cover         false: never send cover deposits to this relay
//   coverPerHour  cover deposits per hour for this relay (default COVER_MAX_PER_HOUR)
//   minSweepFee   least sweep fee in token units (default: relayFee / 5, read on-chain)
// A relay of deployment-97.json whose symbol relays-97.json also lists, at another address, stays served as
// "retired": vouchers already in it can still be withdrawn (naming it), its buckets still get cover, its payouts
// still get finalized; new withdrawals by symbol go to the current relay.
import { existsSync, readFileSync } from 'node:fs';

import { getAddress, isAddress, type Address } from 'viem';

/** SnapRelay.MAX_BUCKET_SIZE */
const MAX_BUCKET_SIZE = 40;

export interface RelayEntry {
  /** Asset symbol the apps name the relay by, e.g. "USDC". */
  symbol: string;
  address: Address;
  bucketSize: number;
  submitter?: Address;
  token?: Address;
  underlying?: Address;
  decimals?: number;
  cover: boolean;
  coverPerHour?: number;
  minSweepFee?: bigint;
  /** Superseded by another relay of the same symbol: served, but not the default for new withdrawals. */
  retired: boolean;
  /** Which file it came from. */
  source: string;
}

export interface RelayList {
  relays: RelayEntry[];
  /** Entries skipped and why, for the startup log. */
  problems: string[];
}

const SYMBOL = /^[A-Za-z][A-Za-z0-9.-]{0,23}$/;

const optAddress = (v: unknown, what: string, problems: string[]): Address | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string' && isAddress(v, { strict: false })) return getAddress(v);
  problems.push(`${what}: not an address`);
  return undefined;
};

const optCount = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

const optUint = (v: unknown): bigint | undefined => {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === 'string' && /^(0|[1-9][0-9]{0,30})$/.test(v)) return BigInt(v);
  return undefined;
};

/** The relays of one file, valid ones only. `json` is the parsed file. */
export function parseRelayFile(json: unknown, source: string): RelayList {
  const problems: string[] = [];
  const relays: RelayEntry[] = [];
  if (typeof json !== 'object' || json === null) return { relays, problems: [`${source}: not a JSON object`] };
  const o = json as Record<string, unknown>;
  const raw = Array.isArray(json) ? json : (o.relays ?? o.relay);
  if (raw === undefined) return { relays, problems };
  if (typeof raw !== 'object' || raw === null) return { relays, problems: [`${source}: "relays" is neither a list nor a map`] };
  const items: [string | undefined, unknown][] = Array.isArray(raw) ? raw.map((e) => [undefined, e]) : Object.entries(raw);
  for (const [key, value] of items) {
    if (typeof value !== 'object' || value === null) {
      problems.push(`${source}: entry ${key ?? '?'} is not an object`);
      continue;
    }
    const e = value as Record<string, unknown>;
    const symbol = typeof e.symbol === 'string' ? e.symbol : key;
    const where = `${source}: relay ${symbol ?? '?'}`;
    if (!symbol || !SYMBOL.test(symbol)) {
      problems.push(`${where}: bad symbol`);
      continue;
    }
    if (key !== undefined && typeof e.symbol === 'string' && e.symbol !== key) {
      problems.push(`${where}: listed under "${key}" but names itself "${e.symbol}"`);
      continue;
    }
    if (typeof e.address !== 'string' || !isAddress(e.address, { strict: false })) {
      problems.push(`${where}: no valid address`);
      continue;
    }
    const bucketSize = Number(e.bucketSize);
    if (!Number.isSafeInteger(bucketSize) || bucketSize < 2 || bucketSize > MAX_BUCKET_SIZE) {
      problems.push(`${where}: bucketSize must be a whole number from 2 to ${MAX_BUCKET_SIZE}`);
      continue;
    }
    const fieldProblems: string[] = [];
    const entry: RelayEntry = {
      symbol,
      address: getAddress(e.address),
      bucketSize,
      submitter: optAddress(e.submitter, `${where} submitter`, fieldProblems),
      token: optAddress(e.token ?? e.confidential, `${where} token`, fieldProblems),
      underlying: optAddress(e.underlying, `${where} underlying`, fieldProblems),
      decimals: optCount(e.decimals),
      cover: e.cover !== false,
      coverPerHour: optCount(e.coverPerHour),
      minSweepFee: optUint(e.minSweepFee),
      retired: e.retired === true,
      source,
    };
    if (fieldProblems.length) {
      // A wrong token or submitter would send money or gas the wrong way: skip the relay, don't guess.
      problems.push(...fieldProblems);
      continue;
    }
    relays.push(entry);
  }
  return { relays, problems };
}

/**
 * The relays of the multi-relay file (if any) merged with those of the main deployment: the multi-relay file wins
 * for a symbol it lists; a deployment relay at another address for that symbol is kept as retired. One entry per
 * address; the first non-retired relay of a symbol is its default.
 */
export function mergeRelayLists(primary: RelayList | null, fallback: RelayList | null): RelayList {
  const problems = [...(primary?.problems ?? []), ...(fallback?.problems ?? [])];
  const out: RelayEntry[] = [];
  const byAddress = new Map<string, RelayEntry>();
  const add = (r: RelayEntry) => {
    const key = r.address.toLowerCase();
    const first = byAddress.get(key);
    if (first) {
      // The multi-relay file listing the deployment's relay again is expected; anything else is a mistake.
      if (first.source === r.source || first.symbol !== r.symbol) problems.push(`${r.source}: relay ${r.symbol} at ${r.address} is listed twice; the first entry counts`);
      return;
    }
    byAddress.set(key, r);
    out.push(r);
  };
  for (const r of primary?.relays ?? []) add(r);
  const primarySymbols = new Set((primary?.relays ?? []).map((r) => r.symbol));
  for (const r of fallback?.relays ?? []) add(primarySymbols.has(r.symbol) ? { ...r, retired: true } : r);
  return { relays: out, problems };
}

const readJson = (url: URL, problems: string[]): unknown => {
  if (!existsSync(url)) return undefined;
  try {
    return JSON.parse(readFileSync(url, 'utf8'));
  } catch (error) {
    problems.push(`${url.pathname}: ${(error as Error).message}`);
    return undefined;
  }
};

export const RELAYS_FILE = new URL('../../utils/src/generated/relays-97.json', import.meta.url);
export const DEPLOYMENT_FILE = new URL('../../utils/src/generated/deployment-97.json', import.meta.url);

/** Reads both files (either may be missing). */
export function loadRelayList(relaysFile: URL = RELAYS_FILE, deploymentFile: URL = DEPLOYMENT_FILE): RelayList {
  const problems: string[] = [];
  const primaryJson = readJson(relaysFile, problems);
  const fallbackJson = readJson(deploymentFile, problems);
  const merged = mergeRelayLists(
    primaryJson === undefined ? null : parseRelayFile(primaryJson, 'relays-97.json'),
    fallbackJson === undefined ? null : parseRelayFile(fallbackJson, 'deployment-97.json'),
  );
  return { relays: merged.relays, problems: [...problems, ...merged.problems] };
}

/** The relay a request names: `address` when given (any relay of that symbol, retired too), else the symbol's default. */
export function pickRelay(relays: RelayEntry[], symbol: unknown, address?: unknown): RelayEntry | undefined {
  if (typeof symbol !== 'string') return undefined;
  const ofSymbol = relays.filter((r) => r.symbol === symbol);
  if (address !== undefined && address !== null) {
    if (typeof address !== 'string' || !isAddress(address, { strict: false })) return undefined;
    return ofSymbol.find((r) => r.address.toLowerCase() === address.toLowerCase());
  }
  return ofSymbol.find((r) => !r.retired);
}

/** What /health shows: the current relay of each symbol, as deployment-97.json's "relay" map did. */
export function relayMap(relays: RelayEntry[]): Record<string, { address: Address; bucketSize: number; submitter?: Address; token?: Address }> {
  const out: Record<string, { address: Address; bucketSize: number; submitter?: Address; token?: Address }> = Object.create(null);
  for (const r of relays) {
    if (r.retired || r.symbol in out) continue;
    out[r.symbol] = { address: r.address, bucketSize: r.bucketSize, submitter: r.submitter, token: r.token };
  }
  return out;
}
