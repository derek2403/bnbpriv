// Deploys a new SnapSubAccount (the EIP-7702 delegate code of sub-wallets and one-time receive addresses) on BNB
// testnet, bound to the SnapRules already deployed, and records it: contracts/deployments/snap-97.json and its copy
// utils/src/generated/deployment-97.json get the new `subAccount` (the one it replaces goes to `subAccountPrevious`,
// so the backend and the apps still recognise addresses delegated to it), and utils/src/generated/abis.ts gets the
// new SnapSubAccount ABI (that line only). Nothing else changes.
//
// Addresses delegated to an earlier SnapSubAccount keep working with it (same storage layout under the same ERC-7201
// namespace, same sweep and rule entry points); they move to the new code with a new authorization the next time a
// sponsored transaction carries one.
//
// Run from contracts/ after a build: npx hardhat build && node scripts/deploy-subaccount.ts
// Reads DEPLOYER_PRIVATE_KEY and BSC_TESTNET_RPC_URL from contracts/.env (or the file ENV_FILE names).
import { readFile, writeFile } from 'node:fs/promises';

import { createPublicClient, createWalletClient, formatEther, getAddress, http, parseGwei, type Abi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

process.loadEnvFile(process.env.ENV_FILE ?? new URL('../.env', import.meta.url));
const rpc = process.env.BSC_TESTNET_RPC_URL;
const key = process.env.DEPLOYER_PRIVATE_KEY;
if (!rpc || !key) throw new Error('contracts/.env needs BSC_TESTNET_RPC_URL and DEPLOYER_PRIVATE_KEY');

const deployer = privateKeyToAccount((key.startsWith('0x') ? key : `0x${key}`) as Hex);
const pc = createPublicClient({ chain: bscTestnet, transport: http(rpc) });
const wc = createWalletClient({ chain: bscTestnet, transport: http(rpc), account: deployer });
if ((await pc.getChainId()) !== 97) throw new Error('not BNB testnet');

const root = new URL('../../', import.meta.url);
const deploymentFile = new URL('contracts/deployments/snap-97.json', root);
const copyFile = new URL('utils/src/generated/deployment-97.json', root);
const abisFile = new URL('utils/src/generated/abis.ts', root);
const artifact = JSON.parse(await readFile(new URL('contracts/artifacts/contracts/SnapSubAccount.sol/SnapSubAccount.json', root), 'utf8')) as { abi: Abi; bytecode: Hex };

const deployment = JSON.parse(await readFile(deploymentFile, 'utf8')) as Record<string, unknown> & { rules: string; subAccount?: string; subAccountPrevious?: string[] };
const rules = getAddress(deployment.rules);
if (!(await pc.getCode({ address: rules }))) throw new Error(`SnapRules ${rules} has no code`);

const minTip = parseGwei('0.2');
const doubled = 2n * (await pc.getGasPrice());
const fees = { maxFeePerGas: doubled > minTip ? doubled : minTip, maxPriorityFeePerGas: minTip };
const start = await pc.getBalance({ address: deployer.address });
console.log(`deployer ${deployer.address}, ${formatEther(start)} tBNB; SnapRules ${rules}`);

const hash = await wc.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args: [rules], ...fees });
const receipt = await pc.waitForTransactionReceipt({ hash });
if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`deploy failed: ${hash}`);
const subAccount = getAddress(receipt.contractAddress);
console.log(`SnapSubAccount ${subAccount} (tx ${hash}, gas ${receipt.gasUsed})`);

// Sanity: the new code is bound to the same rules and has the sponsored entry point.
const bound = await pc.readContract({ address: subAccount, abi: artifact.abi, functionName: 'rules' });
if (getAddress(bound as string) !== rules) throw new Error('the new SnapSubAccount is bound to other rules');
await pc.readContract({ address: subAccount, abi: artifact.abi, functionName: 'BATCH_TYPEHASH' });

const previous = [...(deployment.subAccountPrevious ?? [])];
if (deployment.subAccount && !previous.some((p) => getAddress(p) === getAddress(deployment.subAccount!))) previous.unshift(getAddress(deployment.subAccount));
deployment.subAccount = subAccount;
deployment.subAccountPrevious = previous;
deployment.subAccountDeployedAt = new Date().toISOString();
const json = `${JSON.stringify(deployment, null, 2)}\n`;
await writeFile(deploymentFile, json);
await writeFile(copyFile, json);

const lines = (await readFile(abisFile, 'utf8')).split('\n');
const i = lines.findIndex((l) => l.startsWith('export const snapSubAccountAbi = '));
const line = `export const snapSubAccountAbi = ${JSON.stringify(artifact.abi)} as const;`;
if (i >= 0) lines[i] = line;
else lines.splice(lines.length - 1, 0, line);
await writeFile(abisFile, lines.join('\n'));

console.log(`spent ${formatEther(start - (await pc.getBalance({ address: deployer.address })))} tBNB`);
console.log('snap-97.json, deployment-97.json and the SnapSubAccount ABI written');
