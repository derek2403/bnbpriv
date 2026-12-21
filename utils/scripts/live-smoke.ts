// End-to-end check of live mode on BNB testnet with a throwaway wallet: shield test USDC, read the private
// balance, send privately, and read both sides. Funds the throwaway wallet with a little test BNB from the
// deployer key in contracts/.env. Run: node utils/scripts/live-smoke.ts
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

const steps: string[] = [];
const opts = { onProgress: (p: { step: string }) => steps.push(p.step) };
await snap.payments.shield('USDC', parseAmount('5'), opts);
log(`shielded 5 USDC (${steps.splice(0).join(' → ')})`);

const mine = async () => (await snap.balances.private()).find((b) => b.asset === 'USDC')!.amount;
log(`private USDC: ${formatAmount(await mine())}`);

await snap.payments.send('USDC', funder.address, parseAmount('1.25'), opts);
log(`sent 1.25 USDC privately to the funder (${steps.splice(0).join(' → ')})`);
const after = await mine();
log(`private USDC now: ${formatAmount(after)}`);
if (after !== parseAmount('3.75')) throw new Error(`expected 3.75, got ${formatAmount(after)}`);

const pub = await snap.balances.public();
log(`public: ${pub.map((b) => `${b.asset} ${formatAmount(b.amount)}`).join(', ')}`);
log(`prices: ${JSON.stringify(await snap.balances.prices())}`);
log('live smoke test passed');
process.exit(0);
