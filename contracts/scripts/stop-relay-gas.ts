// Stops the relays' one-time BNB gas allowance (the 0.001 tBNB a relay sent the first time it paid an account).
// Accounts no longer need BNB for gas: the backend sponsors their transactions over EIP-7702 and takes the fee in
// their USDC or WBNB, or from the gas account. Each relay keeps its relay fee and minimum; only gasAllowance goes to 0.
// Gas claims already recorded keep their own allowance and can still be claimed from the gas pool, so the pool's BNB
// is left where it is. Updates gasPayout to "0" in contracts/deployments/relays-97.json.
//
// Run from contracts/: node scripts/stop-relay-gas.ts   (STOP_GAS_DRY_RUN=1 to only print what it would do)
// Reads DEPLOYER_PRIVATE_KEY and BSC_TESTNET_RPC_URL from contracts/.env (or the file ENV_FILE names).
import { readFile, writeFile } from 'node:fs/promises';

import { createPublicClient, createWalletClient, formatEther, getAddress, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

process.loadEnvFile(process.env.ENV_FILE ?? new URL('../.env', import.meta.url));
const rpc = process.env.BSC_TESTNET_RPC_URL;
const key = process.env.DEPLOYER_PRIVATE_KEY as Hex | undefined;
if (!rpc || !key) throw new Error('Set BSC_TESTNET_RPC_URL and DEPLOYER_PRIVATE_KEY in contracts/.env');
const dryRun = process.env.STOP_GAS_DRY_RUN === '1';

const abi = parseAbi([
  'function relayFee() view returns (uint64)',
  'function gasAllowance() view returns (uint256)',
  'function minGasPayout() view returns (uint64)',
  'function owner() view returns (address)',
  'function setFees(uint64 relayFee_, uint256 gasAllowance_, uint64 minGasPayout_)',
]);

const account = privateKeyToAccount(key);
const pc = createPublicClient({ chain: bscTestnet, transport: http(rpc) });
const wc = createWalletClient({ chain: bscTestnet, transport: http(rpc), account });
if ((await pc.getChainId()) !== 97) throw new Error('This script targets BNB testnet (97).');

const file = new URL('../deployments/relays-97.json', import.meta.url);
const doc = JSON.parse(await readFile(file, 'utf8')) as { relay: Record<string, { address: Address; gasPayout: string }> };

for (const [symbol, r] of Object.entries(doc.relay)) {
  const address = getAddress(r.address);
  const [fee, gas, min, owner] = await Promise.all([
    pc.readContract({ address, abi, functionName: 'relayFee' }),
    pc.readContract({ address, abi, functionName: 'gasAllowance' }),
    pc.readContract({ address, abi, functionName: 'minGasPayout' }),
    pc.readContract({ address, abi, functionName: 'owner' }),
  ]);
  if (gas === 0n) {
    console.log(`${symbol}: gas allowance already 0`);
    r.gasPayout = '0';
    continue;
  }
  if (getAddress(owner) !== account.address) throw new Error(`${symbol}: relay ${address} is owned by ${owner}, not the deployer`);
  if (dryRun) {
    console.log(`${symbol}: would set gas allowance ${formatEther(gas)} -> 0 tBNB (fee ${fee}, min ${min} kept)`);
    continue;
  }
  const hash = await wc.writeContract({ address, abi, functionName: 'setFees', args: [fee, 0n, min] });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${symbol}: setFees reverted (${hash})`);
  r.gasPayout = '0';
  console.log(`${symbol}: gas allowance ${formatEther(gas)} -> 0 tBNB (${hash})`);
}

if (!dryRun) {
  await writeFile(file, JSON.stringify(doc, null, 2) + '\n');
  console.log('relays-97.json updated');
}
