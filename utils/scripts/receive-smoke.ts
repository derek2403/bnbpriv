// End-to-end check of private receive on BNB testnet, with throwaway wallets: the payee makes a private-receive
// request (a one-time address), a payer sends 6 public test USDC to it, the payee sweeps it (the backend sends a
// sponsored EIP-7702 transaction: the one-time address never holds BNB), and the relay brings it to the payee's
// main account, encrypted. The backend must be running with the /receive/sweep route (and a short
// COVER_AFTER_MS so buckets fill). Run: node utils/scripts/receive-smoke.ts
import { existsSync } from 'node:fs';

import { createPublicClient, createWalletClient, erc20Abi, http, parseAbi, parseEther, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

import { ASSETS, createSnap, formatAmount, parseAmount, type ActionOptions, type TxResult } from '../src/index.ts';

const env = new URL('../../contracts/.env', import.meta.url);
if (existsSync(env)) process.loadEnvFile(env);
const funder = privateKeyToAccount(process.env.DEPLOYER_PRIVATE_KEY as Hex);
const rpc = process.env.BSC_TESTNET_RPC_URL || 'https://bsc-testnet-rpc.publicnode.com';
const pc = createPublicClient({ chain: bscTestnet, transport: http(rpc) });
const fw = createWalletClient({ chain: bscTestnet, transport: http(rpc), account: funder });
const t0 = Date.now();
const log = (m: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s  ${m}`);
const usdc = ASSETS.USDC.underlying;

// Testnet has few users, so buckets fill mostly with the backend's cover deposits: accept a crowd of one here.
// Never do this in the apps (the default, 3, keeps a withdrawal from pointing straight at its depositor).
const snap = createSnap({
  mode: 'live',
  rpcUrl: rpc,
  backendUrl: process.env.BACKEND_URL ?? 'http://localhost:8787',
  relayDelayMs: { min: 1_000, max: 3_000 },
  relayMinCrowd: 1,
});
const payments = snap.payments as typeof snap.payments & { sweepReceive?: (index: number, opts?: ActionOptions) => Promise<TxResult> };
if (!payments.sweepReceive) throw new Error('payments.sweepReceive is not wired in yet (utils/src/live/receive.ts)');

// The payee's main account sends its own relay withdrawal at the end, so it needs a little BNB.
const { address: main } = await snap.keys.create('smoke-test-passcode');
const payer = privateKeyToAccount(generatePrivateKey());
const pw = createWalletClient({ chain: bscTestnet, transport: http(rpc), account: payer });
const gasPrice = (await pc.getGasPrice()) * 2n;
for (const to of [main, payer.address]) await pc.waitForTransactionReceipt({ hash: await fw.sendTransaction({ to, value: parseEther('0.005'), gasPrice }) });
await pc.waitForTransactionReceipt({
  hash: await fw.writeContract({ address: usdc, abi: parseAbi(['function mint(address,uint256)']), functionName: 'mint', args: [payer.address, parseAmount('6')], gasPrice }),
});
log(`payee ${main}, payer ${payer.address} (6 public USDC)`);

const req = await snap.payments.createRequest({ asset: 'USDC', amount: parseAmount('6'), memo: 'Smoke test', privateReceive: true });
const receive = (await snap.payments.receiveAddresses()).find((r) => r.address === req.payee);
if (!receive) throw new Error('The request has no receive address');
log(`private request: one-time address #${receive.index} ${req.payee}`);

await pc.waitForTransactionReceipt({ hash: await pw.writeContract({ address: usdc, abi: erc20Abi, functionName: 'transfer', args: [req.payee, parseAmount('6')], gasPrice }) });
const status = await snap.payments.requestStatus(req.id);
log(`payer sent 6 USDC: paid ${formatAmount(status.paid)}, in full: ${status.paidInFull}; status ${(await snap.payments.receiveAddresses()).find((r) => r.index === receive.index)?.status}`);
log(`one-time address holds ${formatAmount(await pc.getBalance({ address: req.payee }), 18)} BNB`);

const { hash } = await payments.sweepReceive(receive.index, { onProgress: (p) => log(`  sweep: ${p.step}${p.detail ? ` (${p.detail})` : ''}`) });
const code = await pc.getCode({ address: req.payee });
log(`swept in ${hash}; the address is delegated (${code?.slice(0, 8)}…), holds ${formatAmount(await pc.readContract({ address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [req.payee] }))} public USDC and ${formatAmount(await pc.getBalance({ address: req.payee }), 18)} BNB`);

const ticket = (await snap.subWallets.transfers()).find((t) => t.hash === hash);
if (!ticket) throw new Error('No relay ticket for the sweep');
let last = '';
for (let i = 0; ; i++) {
  if (i >= 90) throw new Error('returning: timed out');
  const st = await snap.subWallets.relayStatus(ticket);
  const line = `${st.state}${st.bucketFill ? ` (${st.bucketFill.have}/${st.bucketFill.need})` : ''}${st.detail ? `: ${st.detail}` : ''}`;
  if (line !== last) log(`relay: ${line}`);
  last = line;
  if (st.state === 'failed') throw new Error('The relay transfer failed');
  if (st.state === 'done') break;
  await new Promise((r) => setTimeout(r, 4_000));
}
const priv = (await snap.balances.private()).find((b) => b.asset === 'USDC')!.amount;
log(`private balance ${formatAmount(priv)} USDC (6 less the 0.3 USDC sweep fee)`);
log(`receive address status: ${(await snap.payments.receiveAddresses()).find((r) => r.index === receive.index)?.status}`);
if (priv !== parseAmount('5.7')) throw new Error('The private balance is not 5.7 USDC');
log('receive smoke test passed');
process.exit(0);
