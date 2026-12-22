// The relays the backend serves (relayList.ts), with what it reads about each from the chain: the token (checked
// against the list), its underlying ERC-20 and wrap rate, and the relay fee. Read once per relay and kept.
import { confidentialAssetAbi, snapRelayAbi } from '@snap/utils/generated/abis';
import { getAddress, isAddressEqual, type Address } from 'viem';

import { account, publicClient } from './config.ts';
import { loadRelayList, pickRelay, relayMap, type RelayEntry } from './relayList.ts';

const list = loadRelayList();
export const RELAYS: readonly RelayEntry[] = list.relays;
/** Entries skipped while loading, for index.ts to log. */
export const relayProblems: readonly string[] = list.problems;

/** One line per relay, for the startup log. */
export const describeRelays = () =>
  RELAYS.map((r) => `${r.symbol}${r.retired ? ' (retired)' : ''} ${r.address.slice(0, 10)}… buckets of ${r.bucketSize}${r.cover ? '' : ', no cover'} [${r.source}]`);

/** The relay a withdrawal names: by symbol, and by address when it names one (a retired relay too). */
export const relayFor = (symbol: unknown, address?: unknown) => pickRelay(RELAYS as RelayEntry[], symbol, address);

export const findRelay = (address: Address) => RELAYS.find((r) => isAddressEqual(r.address, address));

/** What /health shows under "relays": the current relay of each symbol. */
export const healthRelays = () => relayMap(RELAYS as RelayEntry[]);

/** Whether the keeper may send this relay's withdrawFor (an entry without a submitter is checked by simulation). */
export const keeperSubmits = (r: RelayEntry) => !r.submitter || isAddressEqual(r.submitter, account.address);

export interface RelayChain {
  token: Address;
  underlying: Address;
  /** Underlying units per token unit. */
  rate: bigint;
  /** Fee in token units the relay takes from payouts the submitter sends. */
  relayFee: bigint;
}

const chain = new Map<Address, Promise<RelayChain>>();

/**
 * The relay's token, underlying, rate and fee, read once (a failed read is retried next time). Refuses a relay
 * whose token on-chain is not the one the list names: the list would be wrong, and nothing should be sent there.
 */
export function relayChain(relay: Address): Promise<RelayChain> {
  const key = getAddress(relay);
  let p = chain.get(key);
  if (!p) {
    p = (async () => {
      const r = { address: key, abi: snapRelayAbi } as const;
      const [token, relayFee] = await Promise.all([
        publicClient.readContract({ ...r, functionName: 'token' }).then((t) => getAddress(t as Address)),
        publicClient.readContract({ ...r, functionName: 'relayFee' }).then((f) => BigInt(f as bigint)),
      ]);
      const listed = findRelay(key);
      if (listed?.token && !isAddressEqual(listed.token, token)) {
        throw new Error(`relay ${listed.symbol} ${key} holds ${token}, but the list says ${listed.token}`);
      }
      const [underlying, rate] = await Promise.all([
        publicClient.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'underlying' }),
        publicClient.readContract({ address: token, abi: confidentialAssetAbi, functionName: 'rate' }),
      ]);
      return { token, underlying: getAddress(underlying), rate: BigInt(rate), relayFee };
    })();
    chain.set(key, p);
    p.catch(() => {
      if (chain.get(key) === p) chain.delete(key);
    });
  }
  return p;
}

/** The token of each relay that answers; a relay that doesn't is left out (and logged by the caller). */
export async function relayTokens(): Promise<{ relay: RelayEntry; token: Address | null }[]> {
  return Promise.all(RELAYS.map(async (relay) => ({ relay, token: await relayChain(relay.address).then((c) => c.token, () => relay.token ?? null) })));
}

/** USDC's sweep minimum from before the multi-relay list: 0.2 USDC (token units), still SWEEP_MIN_FEE. */
const USDC_MIN_SWEEP_FEE = process.env.SWEEP_MIN_FEE ? BigInt(process.env.SWEEP_MIN_FEE) : undefined;

/**
 * The least sweep fee for a relay, in token units: the list's minSweepFee, else SWEEP_MIN_FEE for USDC, else a
 * fifth of the relay fee (a sweep costs about 2M gas, a relayed withdrawal about 3M plus the gas allowance, and
 * the relay fee is set to be worth more than that; for USDC this is the old 0.2 USDC). Null when nothing sets
 * it (a relay without a fee): sweeping there would be free gas, so sweeps are refused.
 */
export async function minSweepFee(relay: RelayEntry): Promise<bigint | null> {
  if (relay.minSweepFee !== undefined) return relay.minSweepFee;
  if (relay.symbol === 'USDC' && USDC_MIN_SWEEP_FEE !== undefined) return USDC_MIN_SWEEP_FEE;
  const { relayFee } = await relayChain(relay.address);
  return relayFee > 0n ? relayFee / 5n : null;
}
