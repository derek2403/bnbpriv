// End-to-end check of native perps on BNB testnet, with a throwaway wallet: shield USDC, open a small BTC long
// with a hidden stop-loss, wait for the keeper (the SNAP! backend, running on the server) to fill it, read the
// decrypted position, close it, wait for the keeper to settle, and read what came back to the private balance.
// Funded from DEPLOYER_PRIVATE_KEY in contracts/.env. Run: node utils/scripts/perps-smoke.ts
import { existsSync } from 'node:fs';

import { createPublicClient, createWalletClient, http, parseAbi, parseEther, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

import { ASSETS, createSnap, formatAmount, parseAmount, type Position } from '../src/index.ts';

const env = new URL('../../contracts/.env', import.meta.url);
if (existsSync(env)) process.loadEnvFile(env);
const funder = privateKeyToAccount(process.env.DEPLOYER_PRIVATE_KEY as Hex);
const rpc = process.env.BSC_TESTNET_RPC_URL || 'https://bsc-testnet-rpc.publicnode.com';
const pc = createPublicClient({ chain: bscTestnet, transport: http(rpc) });
const fw = createWalletClient({ chain: bscTestnet, transport: http(rpc), account: funder });
const t0 = Date.now();
const log = (m: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s  ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const snap = createSnap({ mode: 'live', rpcUrl: rpc, backendUrl: process.env.BACKEND_URL ?? 'http://localhost:8787' });
const { address } = await snap.keys.create('smoke-test-passcode');
log(`throwaway wallet ${address}`);
// Gas for the operator approval, the order and the close, plus 2 x 0.0005 BNB of keeper fees.
const gasPrice = (await pc.getGasPrice()) * 2n;
await pc.waitForTransactionReceipt({ hash: await fw.sendTransaction({ to: address, value: parseEther('0.02'), gasPrice }) });
await pc.waitForTransactionReceipt({
  hash: await fw.writeContract({ address: ASSETS.USDC.underlying, abi: parseAbi(['function mint(address,uint256)']), functionName: 'mint', args: [address, parseAmount('20')], gasPrice }),
});
await snap.payments.shield('USDC', parseAmount('20'));
const privateUsdc = async () => (await snap.balances.private()).find((b) => b.asset === 'USDC')!.amount;
const before = await privateUsdc();
log(`shielded 20 USDC; private balance ${formatAmount(before)}`);

const btc = (await snap.perps.markets()).find((m) => m.symbol === 'BTC');
if (!btc) throw new Error('No BTC perps market');
log(`BTC mark ${btc.markPrice} (${btc.change24h}% 24h), up to ${btc.maxLeverage}x`);

const stopLoss = Math.round(btc.markPrice * 0.9);
const opened = await snap.perps.open(
  { market: btc.id, side: 'long', margin: parseAmount('10'), leverage: 2, stopLoss },
  { onProgress: (p) => log(`open: ${p.step}${p.detail ? ` (${p.detail})` : ''}`) },
);
log(`order ${opened.positionId} placed in ${opened.hash}; private balance ${formatAmount(await privateUsdc())}`);

async function waitFor(label: string, done: (p: Position | undefined) => boolean, seconds = 300) {
  for (let i = 0; i < seconds / 5; i++) {
    const p = (await snap.perps.positions()).find((x) => x.id === opened.positionId);
    if (done(p)) return p;
    await sleep(5_000);
  }
  throw new Error(`${label}: timed out (is the keeper running on the server?)`);
}

const filled = (await waitFor('fill', (p) => p?.entryPrice !== undefined))!;
log(
  `filled: ${filled.side} ${filled.market} size $${filled.sizeUsd}, margin $${filled.marginUsd}, entry ${filled.entryPrice}, ` +
    `mark ${filled.markPrice}, pnl $${filled.pnlUsd.toFixed(4)}, liquidation ${filled.liquidationPrice?.toFixed(2)}, ` +
    `risk ${filled.risk.toFixed(3)}, stop-loss ${filled.stopLoss}`,
);
// A fill the pool or the open-interest cap can't take opens at size zero, with the margin refunded.
if (filled.sizeUsd !== 20) throw new Error(`filled at size $${filled.sizeUsd}, expected $20 (is the perps pool funded?)`);
if (filled.stopLoss !== stopLoss) throw new Error(`the decrypted stop-loss is ${filled.stopLoss}, expected ${stopLoss}`);

await snap.perps.close(opened.positionId, { onProgress: (p) => log(`close: ${p.step}${p.detail ? ` (${p.detail})` : ''}`) });
log('close requested; waiting for the keeper to settle at the next price');
await waitFor('settle', (p) => p === undefined);
const after = await privateUsdc();
log(`settled: private balance ${formatAmount(after)} (got back ${formatAmount(after - (before - parseAmount('10')))} of the 10 USDC margin)`);
log('perps smoke test passed');
process.exit(0);
