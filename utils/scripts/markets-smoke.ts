// Check of the private prediction markets on BNB testnet, with a throwaway wallet: shield 10 USDC, stake 3 USDC
// on "yes" in market 0 (one encrypted amount per outcome, so the side stays hidden), read the stake back
// (decrypted with the wallet's own key), and list the markets. The backend is not needed until markets close.
// Run: node utils/scripts/markets-smoke.ts   (DEPLOYER_PRIVATE_KEY in contracts/.env funds the throwaway wallet)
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
const progress = { onProgress: (p: { step: string; detail?: string }) => log(`  ${p.step}${p.detail ? `: ${p.detail}` : ''}`) };

const snap = createSnap({ mode: 'live', rpcUrl: rpc, backendUrl: process.env.BACKEND_URL ?? 'http://localhost:8787' });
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

const before = await snap.markets.list();
const market = before.find((m) => m.id === 0);
if (!market) throw new Error('market 0 not found');
if (market.closesAt <= Date.now()) throw new Error(`market 0 closed at ${new Date(market.closesAt).toISOString()}: nothing to stake on`);
log(`market 0: "${market.question}" (${market.outcomes.join(' / ')}), closes ${new Date(market.closesAt).toISOString()}`);

const { hash } = await snap.markets.stake(0, 0, parseAmount('3'), progress);
log(`staked 3 USDC on yes: ${hash}`);
log(`private balance ${formatAmount(await privateUsdc())} (10 - 3)`);

const positions = await snap.markets.positions();
const mine = positions.find((p) => p.id === 'snap-markets:0:0');
if (!mine || mine.side !== 'yes' || mine.sizeUsd !== 3) throw new Error(`unexpected positions: ${JSON.stringify(positions)}`);
if (positions.some((p) => p.id === 'snap-markets:0:1')) throw new Error('the encrypted zero on "no" was counted as a stake');
log(`stake read back: ${mine.sizeUsd} USDC on ${mine.side} in "${mine.market}"`);

for (const m of await snap.markets.list()) {
  const totals = m.totals.map((t) => (t === null ? 'hidden' : formatAmount(t))).join(' / ');
  log(`#${m.id} ${m.question} closes ${new Date(m.closesAt).toISOString()}${m.winner === undefined ? '' : `, winner ${m.outcomes[m.winner]}`}; totals ${totals}`);
}
log('markets smoke test passed');
process.exit(0);
