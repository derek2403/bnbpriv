import { encodeFunctionData, getAddress, isAddress, parseAbi } from 'viem';

import type { AccessApi, AccessGrant, ActionOptions, Address, AssetSymbol, Balance, Hex, SharedAccount } from '../api.ts';
import { ASSETS, ZAMA_ACL } from '../chain.ts';
import { confidentialAssetAbi } from '../generated/abis.ts';
import { activityRows, decryptAmounts, fetchActivity } from './activity.ts';
import type { LiveModuleDeps } from './deps.ts';

/**
 * Read access for an accountant, live, through Zama's ACL on BNB testnet (v0.5.0).
 *
 * The ACL lets an account give another account the right to decrypt its values in one contract until a date
 * (`delegateForUserDecryption(delegate, contract, expiry)`, sent by the owner). Balances and transfer amounts are
 * values of the confidential token contracts, each allowed to the holder and to the token, so a grant for every
 * token contract lets the viewer read the main account's private balances and the amounts of its transfers, and
 * nothing in perps, markets or payment requests. The viewer reads them with a delegated permit signed by its own key
 * (Zama's relayer, /v2/delegated-user-decrypt). One grant or revoke is one transaction: the ACL's multicall.
 *
 * Public: the ACL's DelegatedForUserDecryption event names both addresses and the date, so anyone can see that this
 * account gave that one access. The amounts stay hidden from everyone else.
 *
 * Which viewers this device gave access to is kept in a local record (the ACL has no list to read, and public RPCs
 * won't search its logs far enough); the dates shown always come from the chain.
 */

export const aclAbi = parseAbi([
  'function delegateForUserDecryption(address delegate, address contractAddress, uint64 expirationDate)',
  'function revokeDelegationForUserDecryption(address delegate, address contractAddress)',
  'function getUserDecryptionDelegationExpirationDate(address delegator, address delegate, address contractAddress) view returns (uint64)',
  'function multicall(bytes[] data) returns (bytes[] results)',
]);

const DAY_SECONDS = 86_400;
/** The longest grant the UI offers is a year; more is refused so a typo can't give access for decades. */
export const MAX_GRANT_DAYS = 366;

/** Every confidential token: where the private balances and transfer amounts live. */
export const tokenContracts = (): Address[] => Object.values(ASSETS).map((a) => getAddress(a.confidential));

interface StoredGrant {
  viewer: Address;
  label?: string;
  createdAt: number;
  hash: Hex;
}

/** Checks a grant's inputs; returns the viewer, checksummed. */
export function checkGrant(owner: Address, viewer: string, days: number): Address {
  if (!isAddress(viewer, { strict: false })) throw new Error("That isn't a valid address");
  const v = getAddress(viewer);
  if (v === getAddress(owner)) throw new Error("You can't give read access to your own account");
  if (tokenContracts().includes(v)) throw new Error('That is a token contract, not a person');
  if (!Number.isInteger(days) || days < 1) throw new Error('Access is given in whole days');
  if (days > MAX_GRANT_DAYS) throw new Error('Access can be given for at most a year at a time');
  return v;
}

/** The ACL multicall that gives `viewer` access to every token until `until` (unix seconds). */
export function grantCalls(viewer: Address, until: bigint, tokens = tokenContracts()): Hex[] {
  return tokens.map((t) => encodeFunctionData({ abi: aclAbi, functionName: 'delegateForUserDecryption', args: [viewer, t, until] }));
}

/**
 * The ACL multicall that ends `viewer`'s access. The ACL refuses to revoke what was never given, so only tokens
 * with an expiry on record (active or past) are included.
 */
export function revokeCalls(viewer: Address, expiries: { token: Address; expiry: bigint }[]): Hex[] {
  return expiries.filter((e) => e.expiry > 0n).map((e) => encodeFunctionData({ abi: aclAbi, functionName: 'revokeDelegationForUserDecryption', args: [viewer, e.token] }));
}

/**
 * What the chain says about one viewer's access, from its expiry per token (unix seconds): active only while every
 * token is covered, until the earliest end. `null` when the access is gone or only partly there.
 */
export function grantState(expiries: bigint[], nowSeconds: number): { until: number } | null {
  if (expiries.length === 0 || expiries.some((e) => e <= BigInt(nowSeconds))) return null;
  const earliest = expiries.reduce((a, b) => (b < a ? b : a));
  return { until: Number(earliest) * 1000 };
}

export interface AccessDeps extends LiveModuleDeps {
  prices: () => Promise<Record<AssetSymbol, number>>;
}

export function createAccess(d: AccessDeps): AccessApi {
  const main = () => d.session().main;
  const load = () => d.records.load<StoredGrant[]>('access', []);
  const now = () => Math.floor(Date.now() / 1000);

  /** Expiry per token (unix seconds; 0 if never given or revoked) of `delegator`'s access for `delegate`. */
  async function expiries(delegator: Address, delegate: Address, tokens = tokenContracts()) {
    const values = await Promise.all(
      tokens.map((token) =>
        d.publicClient.readContract({ address: ZAMA_ACL, abi: aclAbi, functionName: 'getUserDecryptionDelegationExpirationDate', args: [delegator, delegate, token] }),
      ),
    );
    return tokens.map((token, i) => ({ token, expiry: values[i]! }));
  }

  return {
    async grant(viewer, days, label, opts) {
      const m = main();
      const v = checkGrant(m.address, viewer, days);
      const until = BigInt(now() + days * DAY_SECONDS);
      const result = await d.write(m, { address: ZAMA_ACL, abi: aclAbi, functionName: 'multicall', args: [grantCalls(v, until)] }, opts, (hash) =>
        d.records.update<StoredGrant[]>('access', [], (list) => [{ viewer: v, label, createdAt: Date.now(), hash }, ...list.filter((g) => g.viewer !== v)]),
      );
      return result;
    },

    async revoke(viewer, opts) {
      const m = main();
      if (!isAddress(viewer, { strict: false })) throw new Error("That isn't a valid address");
      const v = getAddress(viewer);
      opts?.onProgress?.({ step: 'signing', detail: 'Checking what access is on record' });
      const calls = revokeCalls(v, await expiries(m.address, v));
      // The local record stays: a node a block behind can read 0 for access that is there, and dropping the record
      // would hide that access from the list. list() already leaves out what the chain says has ended.
      if (calls.length === 0) throw new Error('This address has no read access to end');
      const result = await d.write(m, { address: ZAMA_ACL, abi: aclAbi, functionName: 'multicall', args: [calls] }, opts);
      await d.records.update<StoredGrant[]>('access', [], (list) => list.filter((g) => g.viewer !== v));
      return result;
    },

    async list() {
      const m = main();
      const stored = await load();
      const t = now();
      // A viewer stays listed while any token is still shared (e.g. a token added since the grant leaves the others
      // covered), so access that is still there can always be ended from here.
      const checked = await Promise.all(
        stored.map(async (g) => ({
          g,
          state: grantState((await expiries(m.address, g.viewer)).map((e) => e.expiry).filter((e) => e > BigInt(t)), t),
        })),
      );
      return checked.filter((c) => c.state).map((c): AccessGrant => ({ viewer: c.g.viewer, label: c.g.label, until: c.state!.until, ...(c.g.hash ? { hash: c.g.hash } : {}) }));
    },

    async readAs(owner, opts?: ActionOptions): Promise<SharedAccount> {
      const me = main();
      if (!isAddress(owner, { strict: false })) throw new Error("That isn't a valid address");
      const o = getAddress(owner);
      if (o === me.address) throw new Error("That's your own account");
      opts?.onProgress?.({ step: 'decrypting', detail: 'Checking the access on-chain' });
      const tokens = tokenContracts();
      const [exp, handles, prices] = await Promise.all([
        expiries(o, me.address, tokens),
        Promise.all(tokens.map((t) => d.publicClient.readContract({ address: t, abi: confidentialAssetAbi, functionName: 'confidentialBalanceOf', args: [o] }) as Promise<Hex>)),
        d.prices(),
      ]);
      const t = now();
      const shared = exp.filter((e) => e.expiry > BigInt(t)).map((e) => e.token);
      if (shared.length === 0) throw new Error("This account hasn't given your address read access, or the access has ended");
      const until = grantState(exp.filter((e) => shared.includes(e.token)).map((e) => e.expiry), t)!.until;

      opts?.onProgress?.({ step: 'decrypting', detail: 'Reading the shared balances' });
      const assets = Object.values(ASSETS).filter((a) => shared.includes(getAddress(a.confidential)));
      let balances: Balance[];
      try {
        // Every shared balance in one pass: one delegated permit (and request) per 10 tokens; empty ones are skipped.
        const amounts = await d.zama.decryptManyAs(
          me,
          o,
          shared,
          assets.map((a) => ({ contract: getAddress(a.confidential), handle: handles[tokens.indexOf(getAddress(a.confidential))]! })),
        );
        balances = assets.map((a, i): Balance => ({ asset: a.symbol, amount: amounts[i]!, usd: (Number(amounts[i]!) / 10 ** a.decimals) * (prices[a.symbol] ?? 0) }));
      } catch (e) {
        const why = e instanceof Error && e.message ? ` (${e.message.split('\n')[0]})` : '';
        throw new Error(`Couldn't read the shared balances${why}. New access can take a few minutes to start working.`);
      }

      opts?.onProgress?.({ step: 'decrypting', detail: 'Reading the shared activity' });
      // The owner is a third party the main account deals with (route main: direct in Balanced).
      const items = await fetchActivity(d, o, 50, 'main');
      const amounts = await decryptAmounts(items, (token, hs) => d.zama.decryptAs(me, o, shared, token, hs), (token) => shared.includes(getAddress(token)));
      return { owner: o, until, balances, transactions: activityRows(items, o, amounts, true) };
    },
  };
}
