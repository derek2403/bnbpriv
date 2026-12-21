// Deploys the native modules on BNB testnet next to the relay (scripts/deploy-snap.ts must have run):
// SnapPerps (with markets listed and an encrypted pool), SnapMarkets (with demo markets), SnapRules and the
// SnapSubAccount delegate code. Updates contracts/deployments/snap-97.json and utils/src/generated/.
//
// Run: npx hardhat run scripts/deploy-modules.ts --network bscTestnet   (KEEPER_ADDRESS in contracts/.env)
import { mkdir, readFile, writeFile } from 'node:fs/promises';

import { bscTestnet as fhevmBscTestnet, sepolia as fhevmSepolia } from '@fhevm/sdk/chains';
import { createFhevmClient, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
import { artifacts, network } from 'hardhat';
import { createPublicClient, getAddress, http, parseAbi, parseEther, parseUnits, type Hex, type PublicClient } from 'viem';

const { viem } = await network.create();
const pc = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
if ((await pc.getChainId()) !== 97) throw new Error('This script targets BNB testnet (97).');
const me = deployer.account.address;
const keeper = getAddress(process.env.KEEPER_ADDRESS!);
const root = new URL('../../', import.meta.url);
const deploymentFile = new URL('contracts/deployments/snap-97.json', root);
const deployment = JSON.parse(await readFile(deploymentFile, 'utf8'));
const usdc = deployment.reused.tokens.find((t: { symbol: string }) => t.symbol === 'USDC');
const cUsdc = getAddress(usdc.confidential);
const feed = getAddress(deployment.reused.priceFeed);
const done = async (hash: Hex) => {
  const r = await pc.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`failed ${hash}`);
};
const log = (s: string) => console.log(s);

// ---------------------------------------------------------------- perps
const perps = await viem.deployContract('SnapPerps', [cUsdc, feed, keeper, parseEther('0.0005')]);
log(`SnapPerps ${perps.address}`);
// Same economics as the earlier exchange: rates in 1e6 = 100%; borrow per second in 1e18.
const crypto = { maxLeverage: 20, maintenanceRate: 10_485n, tradingFeeRate: 524n, borrowRatePerSecond: 512_409_557_603n, maxOpenInterest: 500_000_000_000n };
const stock = { maxLeverage: 10, maintenanceRate: 20_971n, tradingFeeRate: 838n, borrowRatePerSecond: 512_409_557_603n, maxOpenInterest: 200_000_000_000n };
for (const [id, symbol, m] of [[0n, 'BTC', crypto], [1n, 'ETH', crypto], [2n, 'BNB', crypto], [3n, 'NVDA', stock], [4n, 'TSLA', stock]] as const) {
  await done(await perps.write.listMarket([id, { symbol, listed: true, openingPaused: false, ...m }]));
}
log('perps markets listed: BTC, ETH, BNB, NVDA, TSLA');

// The pool: 50,000 test USDC, shielded and moved in encrypted.
const POOL = parseUnits('50000', 6);
const erc20 = parseAbi(['function mint(address,uint256)', 'function approve(address,uint256) returns (bool)']);
await done(await deployer.writeContract({ address: getAddress(usdc.underlying), abi: erc20, functionName: 'mint', args: [me, POOL] }));
await done(await deployer.writeContract({ address: getAddress(usdc.underlying), abi: erc20, functionName: 'approve', args: [cUsdc, POOL] }));
const token = await viem.getContractAt('ConfidentialAsset', cUsdc);
await done(await token.write.wrap([me, POOL]));
await done(await token.write.setOperator([perps.address, Math.floor(Date.now() / 1000) + 365 * 86_400]));
setFhevmRuntimeConfig({});
const fhevm = createFhevmClient({
  chain: fhevmBscTestnet,
  publicClient: pc as unknown as PublicClient,
  options: { keyVerification: { chain: fhevmSepolia, client: createPublicClient({ transport: http('https://ethereum-sepolia-rpc.publicnode.com') }) as PublicClient } },
});
await fhevm.ready;
const enc = await fhevm.encryptValues({ values: [{ type: 'euint64', value: POOL }], contractAddress: perps.address, userAddress: me });
await done(await perps.write.fundPool([enc.encryptedValues[0] as unknown as Hex, enc.inputProof as Hex]));
log('perps pool funded with 50,000 encrypted cUSDC');

// ---------------------------------------------------------------- prediction markets
const markets = await viem.deployContract('SnapMarkets', [cUsdc, 100]); // 1% fee to the owner
const at = (iso: string) => BigInt(Math.floor(Date.parse(iso) / 1000));
for (const [q, closes] of [
  ['BTC above $100,000 on 31 January 2027?', '2027-01-31T00:00:00Z'],
  ['BNB above $500 on 15 January 2027?', '2027-01-15T00:00:00Z'],
  ['NVDA closes 9 January 2027 higher than on 2 January 2027?', '2027-01-09T21:00:00Z'],
] as const) {
  await done(await markets.write.createMarket([q, 2, at(closes), keeper]));
}
log(`SnapMarkets ${markets.address} (3 demo markets, resolved by the keeper)`);

// ---------------------------------------------------------------- rules and the sub-wallet delegate code
const rules = await viem.deployContract('SnapRules', [feed, 300n, 30n, keeper]); // prices up to 5 min old; checks 30 s apart
const subAccount = await viem.deployContract('SnapSubAccount', [rules.address]);
log(`SnapRules ${rules.address}\nSnapSubAccount (EIP-7702 delegate) ${subAccount.address}`);

// ---------------------------------------------------------------- record
Object.assign(deployment, {
  perps: perps.address,
  markets: markets.address,
  rules: rules.address,
  subAccount: subAccount.address,
  modulesDeployedAt: new Date().toISOString(),
});
const json = `${JSON.stringify(deployment, null, 2)}\n`;
await writeFile(deploymentFile, json);
await mkdir(new URL('utils/src/generated/', root), { recursive: true });
await writeFile(new URL('utils/src/generated/deployment-97.json', root), json);
let source = '// Generated by contracts/scripts/deploy-modules.ts. Do not edit.\n';
for (const name of ['SnapRelay', 'PaymentRequests', 'PancakeSwapBatcher', 'ConfidentialAsset', 'SnapOracle', 'PriceFeed', 'SnapPerps', 'SnapMarkets', 'SnapRules', 'SnapSubAccount']) {
  const { abi } = await artifacts.readArtifact(name);
  source += `export const ${name[0]!.toLowerCase()}${name.slice(1)}Abi = ${JSON.stringify(abi)} as const;\n`;
}
await writeFile(new URL('utils/src/generated/abis.ts', root), source);
log('deployment and ABIs written');
process.exit(0);
