// The SNAP! backend: posts oracle prices, runs the private swap batches, finalizes unwraps and relay gas claims,
// and submits relay withdrawals that sub-wallets signed. It never sees a balance or a position: all it decrypts
// is public by design (batch totals with noise, unwrap amounts).
import { writeFile } from 'node:fs/promises';

import { startApi } from './api.ts';
import { account, fhevm, settings, snapDeployment, walletClient } from './config.ts';
import { runActivity } from './jobs/activity.ts';
import { runBatches } from './jobs/batches.ts';
import { runCover } from './jobs/cover.ts';
import { runMarkets } from './jobs/markets.ts';
import { runPerps } from './jobs/perps.ts';
import { postPrices } from './jobs/prices.ts';
import { runRules } from './jobs/rules.ts';
import { runUnwraps } from './jobs/unwraps.ts';
import { runPools } from './jobs/pools.ts';
import { describeRelays, RELAYS, relayProblems } from './relays.ts';
import { roundDone, startWatchdog } from './liveness.ts';
import { log, reason } from './tx.ts';

log(`SNAP! backend ${account.address} on chain ${walletClient.chain.id}`);
startWatchdog();
if (!snapDeployment) log('no SNAP! deployment yet (utils/src/generated/deployment-97.json): relay jobs are off');
for (const line of describeRelays()) log(`relay ${line}`);
for (const problem of relayProblems) log(`relay list: ${problem}`);
if (snapDeployment && RELAYS.length === 0) log('no relays in the relay list: relay jobs are off');
await fhevm.ready;
const api = startApi();

const jobs: [string, () => Promise<void>][] = [
  ['prices', postPrices],
  ['perps', runPerps],
  ['rules', runRules],
  ['markets', runMarkets],
  ['batches', runBatches],
  ['unwraps', runUnwraps],
  ['cover', runCover],
  ['activity', runActivity],
  ['pools', runPools],
];

let running = true;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    running = false;
    api.close();
  });
}
while (running) {
  // Each job runs even when another fails: a broken price source must not hold up swaps or withdrawals.
  for (const [name, job] of jobs) {
    try {
      await job();
    } catch (error) {
      log(`${name} failed: ${reason(error)}`);
    }
  }
  roundDone();
  // The container health check looks at the age of this file.
  if (process.env.ALIVE_FILE) await writeFile(process.env.ALIVE_FILE, '');
  await new Promise((resolve) => setTimeout(resolve, settings.tickMs));
}
