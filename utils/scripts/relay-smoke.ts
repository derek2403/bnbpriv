// End-to-end check of a sub-wallet round trip through the relay on BNB testnet, with a throwaway wallet:
// fund a sub-wallet (encrypted deposit, relayed public payout, gas allowance), then bring the funds back
// (deposit from the sub-wallet, encrypted withdrawal to the main account). The backend must be running
// (with a short COVER_AFTER_MS so buckets fill). Run: node utils/scripts/relay-smoke.ts
import { existsSync } from 'node:fs';

import { createPublicClient, createWalletClient, http, parseAbi, parseEther, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

import { ASSETS, createSnap, formatAmount, parseAmount } from '../src/index.ts';

const env = new URL('../../contracts/.env', import.meta.url);
if (existsSync(env)) process.loadEnvFile(env);
const funder = privateKeyToAccount(process.env.DEPLOYER_PRIVATE_KEY as Hex);
const rpc = process.env.BSC_TESTNET_RPC_URL || 'https://bsc-testnet-rpc.publicnode.com';
const pc = createPublicClient({ chain: bscTestnet, transport: http(rpc) });
const fw = createWalletClient({ chain: bscTestnet, transport: http(rpc), account: funder });
const t0 = Date.now();
const log = (m: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s  ${m}`);

// Testnet has few users, so buckets fill mostly with the backend's cover deposits: accept a crowd of one here.
// Never do this in the apps (the default, 3, keeps a withdrawal from pointing straight at its depositor).
const snap = createSnap({
  mode: 'live',
  rpcUrl: rpc,
  backendUrl: process.env.BACKEND_URL ?? 'http://localhost:8787',
  relayDelayMs: { min: 1_000, max: 3_000 },
  relayMinCrowd: 1,
});
const { address } = await snap.keys.create('smoke-test-passcode');
log(`throwaway wallet ${address}`);
const gasPrice = (await pc.getGasPrice()) * 2n;
await pc.waitForTransactionReceipt({ hash: await fw.sendTransaction({ to: address, value: parseEther('0.01'), gasPrice }) });
await pc.waitForTransactionReceipt({
  hash: await fw.writeContract({ address: ASSETS.USDC.underlying, abi: parseAbi(['function mint(address,uint256)']), functionName: 'mint', args: [address, parseAmount('10')], gasPrice }),
});
await snap.payments.shield('USDC', parseAmount('10'));
const privateUsdc = async () => (await snap.balances.private()).find((b) => b.asset === 'USDC')!.amount;
log(`shielded 10 USDC; private balance ${formatAmount(await privateUsdc())}`);

const sub = await snap.subWallets.create('Smoke test', 'pancakeswap');
log(`sub-wallet #${sub.index} ${sub.address}`);

async function waitDone(ticket: Awaited<ReturnType<typeof snap.subWallets.fund>>, label: string) {
  let last = '';
  for (let i = 0; i < 60; i++) {
    const st = await snap.subWallets.relayStatus(ticket);
    const line = `${st.state}${st.bucketFill ? ` (${st.bucketFill.have}/${st.bucketFill.need})` : ''}${st.detail ? `: ${st.detail}` : ''}`;
    if (line !== last) log(`${label}: ${line}`);
    last = line;
    if (st.state === 'done' || st.state === 'failed') return st.state;
    await new Promise((r) => setTimeout(r, 4_000));
  }
  throw new Error(`${label}: timed out`);
}

const out = await snap.subWallets.fund(sub.index, 'USDC', parseAmount('6'));
log(`funding: deposited 6 USDC into the relay; private balance ${formatAmount(await privateUsdc())}`);
if ((await waitDone(out, 'funding')) !== 'done') throw new Error('funding failed');
for (let i = 0; i < 15; i++) {
  const [w] = await snap.subWallets.list();
  if (w!.gas > 0n && w!.balances[0]!.amount > 0n) break;
  await new Promise((r) => setTimeout(r, 4_000));
}
const [w] = await snap.subWallets.list();
log(`sub-wallet holds ${formatAmount(w!.balances[0]!.amount)} public USDC (6 less the 1 USDC fee) and ${Number(w!.gas) / 1e18} BNB for gas`);

const back = await snap.subWallets.returnFunds(sub.index, 'USDC');
log('returning: the sub-wallet wrapped its USDC and deposited it, locked to the main account');
if ((await waitDone(back, 'returning')) !== 'done') throw new Error('return failed');
log(`private balance back to ${formatAmount(await privateUsdc())} (10 - 6 + 5)`);
log('relay smoke test passed');
process.exit(0);
