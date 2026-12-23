/**
 * Network privacy: which requests go direct and which through the Nym mixnet. Pure, no network, safe for any UI.
 *
 * Every outbound request has a route class, fixed where it is made (which client or fetch the code uses is its route):
 * - `public`: names no address of the user. Prices, pool reserves, block number, gas price, Zama's public key data,
 *   relay events not filtered to one of the user's deposits, token metadata, /sponsor/info, /gas/info, and an app
 *   server's market data (markets, books, prices, boards: protocols/types.ts AppRoute, named at each call site).
 * - `main`: names the main account (or a third party the main account deals with). Its balances, handles, nonce,
 *   transactions, Zama proofs and decryption for it, the gas station for it, the faucet. The main account is the user's
 *   public identity, and Zama encrypts its amounts anyway.
 * - `account`: names one of the user's accounts (sub-wallets, one-time receive addresses) or one of their
 *   transactions, tickets or flows: reads and writes alike, the sponsor, relay withdrawals to an account, and every
 *   app server request that names an account, carries its login or signature, or is made because of one (the markets
 *   of its positions, the book an order is checked against).
 *
 * | mode                | public | main   | account | the user's own RPC may carry |
 * |---------------------|--------|--------|---------|------------------------------|
 * | balanced (default)  | direct | direct | Nym     | public + main                |
 * | maximum             | Nym    | Nym    | Nym     | public + main (through Nym)  |
 * | fast                | direct | direct | direct  | everything                   |
 *
 * In every mode: no single request names two of the user's addresses (the one exception, a fee the gas account pays
 * for an account, is asked in the sheet and goes on the account route); outside Fast the user's own RPC URL (it
 * carries their API key) never carries an account's request; anything that can't be classified goes through Nym.
 */

export type NetworkMode = 'balanced' | 'maximum' | 'fast';
export type RouteClass = 'public' | 'main' | 'account';
export type Via = 'direct' | 'nym';

export const DEFAULT_NETWORK_MODE: NetworkMode = 'balanced';
export const NETWORK_MODES: readonly NetworkMode[] = ['balanced', 'maximum', 'fast'];
export const ROUTE_CLASSES: readonly RouteClass[] = ['public', 'main', 'account'];

export const isNetworkMode = (v: unknown): v is NetworkMode => v === 'balanced' || v === 'maximum' || v === 'fast';

/** Direct or through Nym, for a request on `route` in `mode`. */
export function viaFor(mode: NetworkMode, route: RouteClass): Via {
  if (mode === 'fast') return 'direct';
  if (mode === 'maximum') return 'nym';
  return route === 'account' ? 'nym' : 'direct';
}

/** The user's own RPC (it carries their API key) never carries an account's request, except in Fast. */
export const ownRpcAllowed = (mode: NetworkMode, route: RouteClass): boolean => route !== 'account' || mode === 'fast';

/**
 * Migration from the old keys (localStorage): 'snap-nym' = 'off' (the user turned Nym off) → fast; anything else →
 * balanced. The old 'snap-fast-mode' (the main account's proofs direct) is part of Balanced now. A stored valid mode
 * wins. Nobody lands in Maximum without choosing it.
 */
export function migrateNetworkMode(o: { mode?: string | null; nym?: string | null; fast?: string | null }): NetworkMode {
  if (isNetworkMode(o.mode)) return o.mode;
  return o.nym === 'off' ? 'fast' : 'balanced';
}

/**
 * Whether a page that installed `loaded`'s connection policy can switch to `next` without a reload. A meta CSP can
 * only be added, which tightens it. Balanced allows a fixed list of direct hosts, so Maximum fits under it. Fast
 * installs none.
 */
export function switchNeedsReload(loaded: NetworkMode, next: NetworkMode): boolean {
  if (loaded === next || loaded === 'fast') return false;
  return !(loaded === 'balanced' && next === 'maximum');
}

/** The Zama relayer's endpoints that name a user (or a job of one), with the job id of a poll. */
const RELAYER_PATH = /\/v\d+\/(input-proof|user-decrypt|delegated-user-decrypt|public-decrypt)(?:\/([^/?#]+))?\/?$/;

/**
 * A Zama relayer request → its route class. `main`: the main address, lowercase; undefined while locked. Fail-closed:
 * anything that can't be read as the main account's (or as naming nobody) is `account`.
 *
 * The body fields are @fhevm/sdk 0.14.9's (pinned by utils/test/routing.test.ts):
 * - POST /v2/input-proof: `userAddress` (fetchCoprocessorSignatures);
 * - POST /v3/user-decrypt: `attestedPayload.userAddress` (fetchUserDecryptV2, protocol 0.14+);
 * - POST /v2/user-decrypt: `userAddress` (fetchUserDecryptV1);
 * - POST /v2/delegated-user-decrypt: `delegateAddress`, the reader (fetchDelegatedUserDecryptV1);
 * - POST /v2/public-decrypt: handles only, names nobody;
 * - GET <endpoint>/<jobId>: the poll of a job, on the route its POST had (`jobs`, see noteRelayerJob).
 * Anything else on the relayer (the key URL, the keys, health) names nobody.
 */
export function relayerRoute(req: { path: string; method: string; body?: string | null }, main: string | undefined, jobs: Map<string, RouteClass>): RouteClass {
  const m = RELAYER_PATH.exec(req.path);
  if (!m) return /decrypt|input-proof/.test(req.path) ? 'account' : 'public';
  const kind = m[1]!;
  const job = m[2];
  const method = req.method.toUpperCase();
  if (method === 'GET') return job ? (jobs.get(job) ?? 'account') : 'account';
  if (kind === 'public-decrypt') return 'public';
  let user: unknown;
  try {
    const b = JSON.parse(req.body ?? '') as Record<string, unknown>;
    if (kind === 'delegated-user-decrypt') user = b.delegateAddress;
    else {
      const attested = b.attestedPayload as Record<string, unknown> | undefined;
      user = attested && typeof attested === 'object' ? attested.userAddress : b.userAddress;
    }
  } catch {
    return 'account';
  }
  return typeof user === 'string' && !!main && user.toLowerCase() === main.toLowerCase() ? 'main' : 'account';
}

/**
 * After a relayer POST answers (202, `{ result: { jobId } }`): remember its job's route, so the polls of that job go
 * the same way. Keeps the last 200 jobs.
 */
export function noteRelayerJob(jobs: Map<string, RouteClass>, answer: unknown, route: RouteClass): void {
  const job = (answer as { result?: { jobId?: unknown } } | null | undefined)?.result?.jobId;
  if (typeof job !== 'string' || !job) return;
  jobs.set(job, route);
  while (jobs.size > 200) jobs.delete(jobs.keys().next().value!);
}
