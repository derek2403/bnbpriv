// The backend's HTTP API, reached by the apps through the Nym mixnet.
//   GET  /health                  liveness (503 when the main loop is stuck) and what the backend runs
//   POST /relay/withdraw          submit a withdrawal a sub-wallet signed (body: SignedWithdrawal)
//   POST /receive/sweep           sponsor a one-time receive address's signed sweep into the relay (EIP-7702)
//   GET  /activity/:address       confidential transfers touching an address (amounts as encrypted handles)
//   POST /faucet                  "Get test tokens" for an address (body: { address }): tBNB, then cUSDC, cNVDA, cTSLA
//   GET  /faucet/:address         that claim's progress: { state, steps, txs, error?, nextAllowedAt }
//   GET  /gas/info                the gas station: { station, feeBps, minTopUp, maxDripWei, bnbUsd, ... } (gas.ts)
//   POST /gas/topup               credit a cUSDC transfer to the station (body: { main, hash [, ts, signature] })
//   POST /gas/account             a gas account's balance and history (body: { main, ts, signature }, EIP-712)
//   POST /gas/drip                send tBNB for network fees from the gas account (body: signed GasDrip)
//   POST /gas/advance             send a main account with no BNB a little tBNB as gas-account debt (body: signed GasAdvance)
//   GET  /sponsor/info            sponsored batches (EIP-7702): code, sponsor, fee tokens and price per gas (sponsor.ts)
//   POST /sponsor/quote           the gas and fee of a batch of calls (body: { address, calls })
//   POST /sponsor/execute         send a batch a sub-wallet signed, paying its gas (body: { address, batch, signature, ... })
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { isAddress } from 'viem';

import { account, settings } from './config.ts';
import { activityOf } from './jobs/activity.ts';
import { RequestError } from './errors.ts';
import { healthRelays } from './relays.ts';
import { faucetStatus, requestFaucet } from './faucet.ts';
import { gasAccount, gasAdvance, gasDrip, gasInfo, gasTopUp } from './gas.ts';
import { submitWithdrawal, type SignedWithdrawal } from './relay.ts';
import { sponsorExecute, sponsorInfo, sponsorQuote } from './sponsor.ts';
import { submitSweep } from './sweep.ts';
import { roundAge, STALE_MS } from './liveness.ts';
import { log, queued, reason } from './tx.ts';

const MAX_BODY = 64 * 1024;

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new RequestError('Body too large', 413);
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError('Body is not JSON');
  }
}

function reply(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    'content-type': 'application/json',
    // The apps are served from other origins (and the extension); nothing here uses cookies.
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  });
  res.end(JSON.stringify(body, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
}

export function startApi() {
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (req.method === 'OPTIONS') return reply(res, 204, null);
        if (req.method === 'GET' && url.pathname === '/health') {
          // Stale when the main loop hasn't completed a round lately: prices, swaps and claims have stopped.
          const age = roundAge();
          const ok = age <= STALE_MS;
          return reply(res, ok ? 200 : 503, {
            ok,
            lastRoundAgeMs: age,
            submitter: account.address,
            relays: healthRelays(),
            queued: { prices: queued('prices'), urgent: queued('urgent'), gas: queued('gas'), routine: queued('routine') },
          });
        }
        const activity = /^\/activity\/(0x[0-9a-fA-F]{40})$/.exec(url.pathname);
        if (req.method === 'GET' && activity) {
          if (!isAddress(activity[1]!, { strict: false })) throw new RequestError('Not an address');
          const limit = Number(url.searchParams.get('limit') ?? 50);
          return reply(res, 200, { items: activityOf(activity[1] as `0x${string}`, Number.isSafeInteger(limit) && limit > 0 ? limit : 50) });
        }
        if (req.method === 'POST' && url.pathname === '/faucet') {
          const { status, body } = await requestFaucet(await readJson(req));
          return reply(res, status, body);
        }
        const faucet = /^\/faucet\/(0x[0-9a-fA-F]{40})$/.exec(url.pathname);
        if (req.method === 'GET' && faucet) return reply(res, 200, faucetStatus(faucet[1] as `0x${string}`));
        if (req.method === 'GET' && url.pathname === '/gas/info') return reply(res, 200, await gasInfo());
        if (req.method === 'POST' && url.pathname === '/gas/topup') return reply(res, 200, await gasTopUp(await readJson(req)));
        if (req.method === 'POST' && url.pathname === '/gas/account') return reply(res, 200, await gasAccount(await readJson(req)));
        if (req.method === 'POST' && url.pathname === '/gas/drip') return reply(res, 200, await gasDrip(await readJson(req)));
        if (req.method === 'POST' && url.pathname === '/gas/advance') return reply(res, 200, await gasAdvance(await readJson(req)));
        if (req.method === 'GET' && url.pathname === '/sponsor/info') return reply(res, 200, await sponsorInfo());
        if (req.method === 'POST' && url.pathname === '/sponsor/quote') return reply(res, 200, await sponsorQuote(await readJson(req)));
        if (req.method === 'POST' && url.pathname === '/sponsor/execute') return reply(res, 200, await sponsorExecute(await readJson(req)));
        if (req.method === 'POST' && url.pathname === '/receive/sweep') {
          return reply(res, 200, await submitSweep(await readJson(req)));
        }
        if (req.method === 'POST' && url.pathname === '/relay/withdraw') {
          return reply(res, 200, await submitWithdrawal((await readJson(req)) as SignedWithdrawal));
        }
        reply(res, 404, { error: 'Not found' });
      } catch (error) {
        const status = error instanceof RequestError ? error.status : 500;
        // The short message only: a full viem error carries the RPC URL (which may hold a key) and request bodies.
        if (status === 500) log(`api error: ${reason(error)}`);
        const details = error instanceof RequestError ? error.details : undefined;
        reply(res, status, { ...details, error: status === 500 ? 'Internal error' : (error as Error).message });
      }
    })();
  });
  // A request must arrive whole within these (Node's defaults are 60 s and 5 min): slow senders can't hold
  // connections open for long. Answers may still take as long as a transaction does.
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.listen(settings.port, () => log(`API on port ${settings.port}`));
  return server;
}
