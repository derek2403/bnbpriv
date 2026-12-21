// The backend's HTTP API, reached by the apps through the Nym mixnet.
//   GET  /health                  liveness and what the backend runs
//   POST /relay/withdraw          submit a withdrawal a sub-wallet signed (body: SignedWithdrawal)
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { account, settings, snapDeployment } from './config.ts';
import { RequestError, submitWithdrawal, type SignedWithdrawal } from './relay.ts';
import { log, queued } from './tx.ts';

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
          return reply(res, 200, {
            ok: true,
            submitter: account.address,
            relays: snapDeployment?.relay ?? {},
            queued: { urgent: queued('urgent'), routine: queued('routine') },
          });
        }
        if (req.method === 'POST' && url.pathname === '/relay/withdraw') {
          return reply(res, 200, await submitWithdrawal((await readJson(req)) as SignedWithdrawal));
        }
        reply(res, 404, { error: 'Not found' });
      } catch (error) {
        const status = error instanceof RequestError ? error.status : 500;
        if (status === 500) log(`api error: ${error instanceof Error ? error.message : String(error)}`);
        reply(res, status, { error: status === 500 ? 'Internal error' : (error as Error).message });
      }
    })();
  });
  server.listen(settings.port, () => log(`API on port ${settings.port}`));
  return server;
}
