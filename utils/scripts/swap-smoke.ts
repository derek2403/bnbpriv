// End-to-end check of a private swap on BNB testnet with a throwaway wallet: shield 5 test USDC, swap 2 of them
// to test NVDA through a batch, and wait for the backend to trade and claim it. The backend must be running.
// Run: node utils/scripts/swap-smoke.ts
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

const snap = createSnap({ mode: 'live', rpcUrl: rpc });
const { address } = await snap.keys.create('smoke-test-passcode');
log(`throwaway wallet ${address}`);

const gasPrice = (await pc.getGasPrice()) * 2n;
await pc.waitForTransactionReceipt({ hash: await fw.sendTransaction({ to: address, value: parseEther('0.005'), gasPrice }) });
await pc.waitForTransactionReceipt({
  hash: await fw.writeContract({ address: ASSETS.USDC.underlying, abi: parseAbi(['function mint(address,uint256)']), functionName: 'mint', args: [address, parseAmount('5')], gasPrice }),
});
log('funded with 0.005 tBNB and 5 test USDC');

const opts = { onProgress: (p: { step: string; detail?: string }) => log(`  ${p.step}${p.detail ? `: ${p.detail}` : ''}`) };
await snap.payments.shield('USDC', parseAmount('5'));
log('shielded 5 USDC');
const q = await snap.swaps.quote('USDC', 'NVDA', parseAmount('2'));
log(`quote: about ${formatAmount(q.amountOut)} NVDA (fresh price: ${q.fresh})`);
const ticket = await snap.swaps.swap('USDC', 'NVDA', parseAmount('2'), opts);
log(`joined batch ${ticket.batchId}`);
for (let i = 0; i < 40; i++) {
  await new Promise((r) => setTimeout(r, 5_000));
  const st = await snap.swaps.status(ticket);
  if (i % 3 === 0 || st.state === 'claimed' || st.state === 'cancelled') log(`status: ${st.state}${st.amountOut !== undefined ? `, received ${formatAmount(st.amountOut)} NVDA` : ''}`);
  if (st.state === 'claimed' || st.state === 'cancelled') break;
}
const bal = await snap.balances.private();
log(`private balances: ${bal.map((b) => `${b.asset} ${formatAmount(b.amount)}`).join(', ')}`);
process.exit(0);
