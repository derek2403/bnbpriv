// End-to-end check of payment requests on BNB testnet with two throwaway wallets: an on-chain request paid in
// two parts, a private-receive request paid to a one-time address, and the payee's activity (needs the
// backend running for activity). Run: node utils/scripts/requests-smoke.ts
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

const backendUrl = process.env.BACKEND_URL ?? 'http://localhost:8787';
const payee = createSnap({ mode: 'live', rpcUrl: rpc, backendUrl });
const payer = createSnap({ mode: 'live', rpcUrl: rpc, backendUrl });
const a = (await payee.keys.create('payee-passcode')).address;
const b = (await payer.keys.create('payer-passcode')).address;
const gasPrice = (await pc.getGasPrice()) * 2n;
for (const to of [a, b]) await pc.waitForTransactionReceipt({ hash: await fw.sendTransaction({ to, value: parseEther('0.005'), gasPrice }) });
await pc.waitForTransactionReceipt({
  hash: await fw.writeContract({ address: ASSETS.USDC.underlying, abi: parseAbi(['function mint(address,uint256)']), functionName: 'mint', args: [b, parseAmount('80')], gasPrice }),
});
await payer.payments.shield('USDC', parseAmount('80'));
log(`payee ${a}, payer ${b} (80 USDC shielded)`);

const req = await payee.payments.createRequest({ asset: 'USDC', amount: parseAmount('45'), memo: 'Dinner' });
log(`on-chain request ${req.id.slice(0, 10)}…, link ${req.link.slice(0, 40)}…`);
const parsed = await payer.payments.parseRequestLink(req.link);
log(`payer reads the link: ${formatAmount(parsed.amount)} ${parsed.asset} for "${parsed.memo}"`);
await payer.payments.payRequest(parsed.id, parseAmount('30'));
let st = await payee.payments.requestStatus(req.id);
log(`after 30: paid ${formatAmount(st.paid)}, in full: ${st.paidInFull}`);
await payer.payments.payRequest(parsed.id, parseAmount('15'));
st = await payee.payments.requestStatus(req.id);
log(`after 15 more: paid ${formatAmount(st.paid)}, in full: ${st.paidInFull}`);
if (!st.paidInFull || st.paid !== parseAmount('45')) throw new Error('on-chain request not paid in full');

const priv = await payee.payments.createRequest({ asset: 'USDC', amount: parseAmount('20'), memo: 'Private', privateReceive: true });
log(`private-receive request to one-time address ${priv.payee}`);
const p2 = await payer.payments.parseRequestLink(priv.link);
await payer.payments.payRequest(p2.id, parseAmount('20'));
const ps = await payee.payments.requestStatus(priv.id);
log(`private request: paid ${formatAmount(ps.paid)}, in full: ${ps.paidInFull}`);
if (!ps.paidInFull) throw new Error('private request not paid');
const ra = await payee.payments.receiveAddresses();
log(`receive addresses: ${ra.map((r) => `${r.address.slice(0, 8)}… ${r.status} ${r.received?.map((x) => formatAmount(x.amount)).join('+')}`).join(', ')}`);

await new Promise((r) => setTimeout(r, 8_000));
const act = await payee.activity.list();
log(`payee activity: ${act.map((x) => `${x.description} ${x.amount === null ? '(hidden)' : formatAmount(x.amount)}`).join('; ')}`);
const actB = await payer.activity.list();
log(`payer activity: ${actB.map((x) => `${x.description} ${x.amount === null ? '(hidden)' : formatAmount(x.amount)}`).join('; ')}`);
log('requests smoke test passed');
process.exit(0);
