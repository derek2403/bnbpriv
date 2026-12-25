// Times one sub-wallet funding through the relay on BNB testnet, step by step, with a throwaway wallet funded
// from the deployer (contracts/.env). Relayed withdrawals go to the deployed backend (only the relay's submitter
// may send them).
//
//   node utils/scripts/relay-timing.ts before   the deployed backend's cover, the app's default 30-120 s delay
//   node utils/scripts/relay-timing.ts after    plus the fast cover job run here with a throwaway keeper
//                                               (relay-cover-local.ts), and a 5-20 s delay
//
// The status is asked every 2 s, so the times are the chain's and the backend's, not the app's polling (the app
// asks every 15 s in fundAndWait, 20-60 s in the watchers). The throwaway keeper's leftover tBNB goes back to the
// deployer at the end.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

import { createPublicClient, createWalletClient, http, parseAbi, parseEther, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

import { API_ORIGIN } from '../../wallet-ui/site.ts';
import { ASSETS, createSnap, formatAmount, parseAmount } from '../src/index.ts';

const mode = process.argv[2];
if (mode !== 'before' && mode !== 'after') throw new Error('Usage: node utils/scripts/relay-timing.ts before|after');
const env = new URL('../../contracts/.env', import.meta.url);
if (existsSync(env)) process.loadEnvFile(env);
const funder = privateKeyToAccount(process.env.DEPLOYER_PRIVATE_KEY as Hex);
const rpc = process.env.BSC_TESTNET_RPC_URL || 'https://bsc-testnet-rpc.publicnode.com';
const backendUrl = process.env.BACKEND_URL ?? API_ORIGIN;
const pc = createPublicClient({ chain: bscTestnet, transport: http(rpc) });
const fw = createWalletClient({ chain: bscTestnet, transport: http(rpc), account: funder });
const t0 = Date.now();
const at = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6);
const log = (m: string) => console.log(`${at()}s  ${m}`);
const gasPrice = (await pc.getGasPrice()) * 2n;

// The fast cover job, with a throwaway keeper holding 0.05 tBNB.
let child: ReturnType<typeof spawn> | undefined;
const keeperKey = generatePrivateKey();
const keeper = privateKeyToAccount(keeperKey);
if (mode === 'after') {
  await pc.waitForTransactionReceipt({ hash: await fw.sendTransaction({ to: keeper.address, value: parseEther('0.05'), gasPrice }) });
  log(`throwaway keeper ${keeper.address} funded with 0.05 tBNB`);
  child = spawn(process.execPath, [new URL('./relay-cover-local.ts', import.meta.url).pathname], {
    env: {
      ...process.env,
      KEEPER_PRIVATE_KEY: keeperKey,
      EXPECT_KEEPER: keeper.address,
      RPC_URL: rpc,
      RELAY_PROFILE: 'fast',
      COVER_AFTER_MS: '0',
      COVER_POLL_MS: '2000',
      COVER_MIN_KEEPER_BNB: '0.01',
      KEEPER_RESERVE_BNB: '0.005',
      LOOKBACK_BLOCKS: '2000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const s of [child.stdout!, child.stderr!]) s.on('data', (b: Buffer) => process.stdout.write(String(b).split('\n').filter(Boolean).map((l) => `${at()}s  [cover] ${l}\n`).join('')));
}

const snap = createSnap({
  mode: 'live',
  rpcUrl: rpc,
  backendUrl,
  // The app's default is 30-120 s; the fast profile proposes 5-20 s on testnet.
  ...(mode === 'after' ? { relayDelayMs: { min: 5_000, max: 20_000 } } : {}),
  relayMinCrowd: 1, // as the wallet UI on testnet
});
const { address } = await snap.keys.create('timing-test-passcode');
log(`throwaway wallet ${address}`);
await pc.waitForTransactionReceipt({ hash: await fw.sendTransaction({ to: address, value: parseEther('0.01'), gasPrice }) });
await pc.waitForTransactionReceipt({
  hash: await fw.writeContract({ address: ASSETS.USDC.underlying, abi: parseAbi(['function mint(address,uint256)']), functionName: 'mint', args: [address, parseAmount('10')], gasPrice }),
});
await snap.payments.shield('USDC', parseAmount('10'));
log('shielded 10 USDC');
const sub = await snap.subWallets.create('Timing', 'pancakeswap');
log(`sub-wallet #${sub.index} ${sub.address}`);

const marks: [string, number][] = [];
const mark = (label: string) => {
  marks.push([label, Date.now()]);
  log(label);
};
const start = Date.now();
mark('fund() called');
const ticket = await snap.subWallets.fund(sub.index, 'USDC', parseAmount('6'));
mark('deposit mined (fund() returned)');
let last = '';
let delayMs: number | undefined;
for (let i = 0; i < 400; i++) {
  const st = await snap.subWallets.relayStatus(ticket).catch((e: unknown) => ({ state: 'error', detail: String(e) }) as never);
  const line = `${st.state}${st.bucketFill ? ` ${st.bucketFill.have}/${st.bucketFill.need}` : ''}${st.detail ? `: ${st.detail}` : ''}`;
  if (line !== last) {
    if (st.state === 'waiting-delay' && st.readyAt) delayMs = st.readyAt - Date.now();
    mark(line + (st.state === 'waiting-delay' && delayMs ? ` (random delay ${(delayMs / 1000).toFixed(0)} s)` : ''));
  }
  last = line;
  if (st.state === 'done' || st.state === 'failed') break;
  await new Promise((r) => setTimeout(r, 2_000));
}
const total = (Date.now() - start) / 1000;
for (let i = 0; i < 20; i++) {
  const [w] = await snap.subWallets.list();
  if (w && w.balances.some((b) => b.amount > 0n)) {
    log(`sub-wallet holds ${w.balances.map((b) => `${formatAmount(b.amount)} ${b.asset}`).join(', ')} and ${Number(w.gas) / 1e18} BNB`);
    break;
  }
  await new Promise((r) => setTimeout(r, 3_000));
}
console.log(`\n${mode}: fund() to done ${total.toFixed(0)} s`);
let prev = start;
for (const [label, t] of marks) {
  console.log(`  +${((t - prev) / 1000).toFixed(1).padStart(6)} s  at ${((t - start) / 1000).toFixed(1).padStart(6)} s  ${label}`);
  prev = t;
}

if (child) {
  child.kill();
  // The keeper's leftover tBNB back to the deployer.
  const kw = createWalletClient({ chain: bscTestnet, transport: http(rpc), account: keeper });
  const balance = await pc.getBalance({ address: keeper.address });
  const fee = 21_000n * gasPrice;
  if (balance > fee) await pc.waitForTransactionReceipt({ hash: await kw.sendTransaction({ to: funder.address, value: balance - fee, gas: 21_000n, gasPrice }) });
  log(`throwaway keeper spent ${Number(parseEther('0.05') - balance) / 1e18} tBNB on cover; the rest went back`);
}
process.exit(0);
