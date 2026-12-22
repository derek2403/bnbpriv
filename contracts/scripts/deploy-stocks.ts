// Deploys more SNAP! stocks on BNB testnet, each exactly like NVDA and TSLA: a TestAsset (18 decimals, open
// mint), its ConfidentialAsset wrapper (ERC-7984, 6 decimals), an oracle source on the keeper's PriceFeed market,
// a PancakeSwapBatcher per direction (USDC->stock, stock->USDC: 3% slippage guard, the keeper as dispatcher, the
// same noise bounds and noise reserves) and a PancakeSwap v2 USDC/stock pool with about 50,000 test USDC at the
// current Hyperliquid "xyz" price.
//
// Idempotent: every step checks the chain or contracts/deployments/stocks-97.json first and skips what is done,
// and the file is rewritten after every deployment, so a run that stops halfway can simply be run again.
// Writes contracts/deployments/stocks-97.json and its copy utils/src/generated/stocks-97.json.
//
// Run: npx hardhat run scripts/deploy-stocks.ts --network bscTestnet
// Needs in contracts/.env: DEPLOYER_PRIVATE_KEY (owner of the oracle and the price feed), BSC_TESTNET_RPC_URL,
// KEEPER_ADDRESS (the backend's address, which dispatches batches). Optional: STOCKS_MAX_BNB (default 0.2), the
// most tBNB this run may spend before it stops.
import { mkdir, readFile, writeFile } from 'node:fs/promises';

import dotenv from 'dotenv';
import { network } from 'hardhat';
import { formatEther, getAddress, maxUint256, parseAbi, parseUnits, zeroAddress, type Address, type Hex } from 'viem';

dotenv.config({ path: new URL('../.env', import.meta.url).pathname, quiet: true });

const STOCKS = [
  { symbol: 'AAPL', name: 'Apple', marketId: 5 },
  { symbol: 'MSFT', name: 'Microsoft', marketId: 6 },
  { symbol: 'GOOGL', name: 'Alphabet', marketId: 7 },
  { symbol: 'AMZN', name: 'Amazon', marketId: 8 },
  { symbol: 'META', name: 'Meta', marketId: 9 },
  { symbol: 'NFLX', name: 'Netflix', marketId: 10 },
  { symbol: 'AMD', name: 'AMD', marketId: 11 },
  { symbol: 'PLTR', name: 'Palantir', marketId: 12 },
  { symbol: 'COIN', name: 'Coinbase', marketId: 13 },
  { symbol: 'MSTR', name: 'Strategy', marketId: 14 },
] as const;

// The same parameters as the live NVDA and TSLA batchers (read from the chain).
const SLIPPAGE_BPS = 300;
const BUY_NOISE = 1_048_576n; // 2^20 cUSDC units, about 1 USDC
const SELL_NOISE = 16_384n; // 2^14 units of the 6-decimal wrapper, about 0.016 shares
const BUY_RESERVE = parseUnits('20', 6); // 20 test USDC of noise reserve
const SELL_RESERVE = parseUnits('1', 18); // one test share of noise reserve
const POOL_USDC = parseUnits('50000', 6);

type Stock = {
  symbol: string;
  name: string;
  marketId: number;
  underlying: Address;
  confidential: Address;
  decimals: 18;
  batcherBuy: Address;
  batcherSell: Address;
  pair: Address;
};

const { viem } = await network.create();
const pc = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
if ((await pc.getChainId()) !== 97) throw new Error('This script targets BNB testnet (97).');
const me = deployer.account.address;
const keeper = getAddress(process.env.KEEPER_ADDRESS!);
const budget = Number(process.env.STOCKS_MAX_BNB ?? '0.2');

const root = new URL('../../', import.meta.url);
const snap = JSON.parse(await readFile(new URL('contracts/deployments/snap-97.json', root), 'utf8'));
const usdcToken = snap.reused.tokens.find((t: { symbol: string }) => t.symbol === 'USDC');
const usdc = getAddress(usdcToken.underlying);
const cUsdc = getAddress(usdcToken.confidential);
const router = getAddress(snap.reused.router);
const oracleAddress = getAddress(snap.reused.oracle);
const feedAddress = getAddress(snap.reused.priceFeed);

const outFile = new URL('contracts/deployments/stocks-97.json', root);
const copyFile = new URL('utils/src/generated/stocks-97.json', root);
const existing: { stocks?: Stock[] } = JSON.parse(await readFile(outFile, 'utf8').catch(() => '{}'));
const stocks: Stock[] = STOCKS.map((s) => {
  const known = existing.stocks?.find((x) => x.symbol === s.symbol);
  return {
    symbol: s.symbol,
    name: s.name,
    marketId: s.marketId,
    underlying: known?.underlying ?? zeroAddress,
    confidential: known?.confidential ?? zeroAddress,
    decimals: 18,
    batcherBuy: known?.batcherBuy ?? zeroAddress,
    batcherSell: known?.batcherSell ?? zeroAddress,
    pair: known?.pair ?? zeroAddress,
  };
});
const save = async () => {
  const json = `${JSON.stringify({ chainId: 97, stocks }, null, 2)}\n`;
  await writeFile(outFile, json);
  await mkdir(new URL('utils/src/generated/', root), { recursive: true });
  await writeFile(copyFile, json);
};

const startBalance = await pc.getBalance({ address: me });
// Counted from receipts, not the balance, so a top-up arriving mid-run does not hide what was spent.
let txCount = 0;
let feesWei = 0n;
const spent = async () => Number(formatEther(feesWei));
const guard = async () => {
  const s = await spent();
  if (s > budget) throw new Error(`stopping: ${s.toFixed(5)} tBNB spent, over the ${budget} tBNB budget`);
};
const done = async (hash: Hex) => {
  const r = await pc.waitForTransactionReceipt({ hash });
  txCount++;
  feesWei += r.gasUsed * r.effectiveGasPrice;
  if (r.status !== 'success') throw new Error(`failed ${hash}`);
};
type Deployable = 'TestAsset' | 'ConfidentialAsset' | 'PancakeSwapBatcher';
const deploy = async (name: Deployable, args: readonly unknown[]): Promise<Address> => {
  const { contract, deploymentTransaction } = await viem.sendDeploymentTransaction(name, args as never);
  await done(deploymentTransaction.hash);
  return getAddress(contract.address);
};
const has = async (a: Address) => a !== zeroAddress && ((await pc.getCode({ address: a })) ?? '0x') !== '0x';
const log = (s: string) => console.log(s);

const erc20 = parseAbi([
  'function mint(address,uint256)',
  'function approve(address,uint256) returns (bool)',
  'function allowance(address,address) view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);
const routerAbi = parseAbi([
  'function factory() view returns (address)',
  'function addLiquidity(address tokenA, address tokenB, uint256 amountADesired, uint256 amountBDesired, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) returns (uint256, uint256, uint256)',
]);
const factoryAbi = parseAbi(['function getPair(address,address) view returns (address)']);
const pairAbi = parseAbi(['function getReserves() view returns (uint112,uint112,uint32)']);
const oracle = await viem.getContractAt('SnapOracle', oracleAddress);
const feed = await viem.getContractAt('PriceFeed', feedAddress);
const factory = await pc.readContract({ address: router, abi: routerAbi, functionName: 'factory' });

// Current prices from Hyperliquid's stock dex (the same source the keeper posts from).
const mids = (await (
  await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'allMids', dex: 'xyz' }),
  })
).json()) as Record<string, string>;
const priceOf = (symbol: string) => {
  const p = Number(mids[`xyz:${symbol}`]);
  if (!(p > 0)) throw new Error(`no Hyperliquid price for xyz:${symbol}`);
  return p;
};

log(`deployer ${me}, balance ${formatEther(startBalance)} tBNB, keeper ${keeper}, budget ${budget} tBNB`);

for (const s of stocks) {
  await guard();
  const price = priceOf(s.symbol);

  // ------------------------------------------------------------ tokens
  if (!(await has(s.underlying))) {
    s.underlying = await deploy('TestAsset', [`Test ${s.name} (not a real share)`, `t${s.symbol}`, 18]);
    await save();
    log(`${s.symbol} TestAsset ${s.underlying}`);
  }
  if (!(await has(s.confidential))) {
    s.confidential = await deploy('ConfidentialAsset', [s.underlying, `Confidential t${s.symbol}`, `ct${s.symbol}`]);
    await save();
    log(`${s.symbol} ConfidentialAsset ${s.confidential}`);
  }

  // ------------------------------------------------------------ oracle source
  const [listed, , marketId] = await oracle.read.sources([s.underlying]);
  if (!listed || Number(marketId) !== s.marketId) {
    await done(await oracle.write.setSource([s.underlying, false, s.marketId]));
    log(`${s.symbol} oracle source: PriceFeed market ${s.marketId}`);
  }

  // ------------------------------------------------------------ batchers
  if (!(await has(s.batcherBuy))) {
    s.batcherBuy = await deploy('PancakeSwapBatcher', [cUsdc, s.confidential, router, oracleAddress, SLIPPAGE_BPS, BUY_NOISE, keeper]);
    await save();
    log(`${s.symbol} batcher USDC->${s.symbol} ${s.batcherBuy}`);
  }
  if (!(await has(s.batcherSell))) {
    s.batcherSell = await deploy('PancakeSwapBatcher', [s.confidential, cUsdc, router, oracleAddress, SLIPPAGE_BPS, SELL_NOISE, keeper]);
    await save();
    log(`${s.symbol} batcher ${s.symbol}->USDC ${s.batcherSell}`);
  }

  // ------------------------------------------------------------ noise reserves (anyone may add)
  for (const [batcherAddress, token, amount] of [
    [s.batcherBuy, usdc, BUY_RESERVE],
    [s.batcherSell, s.underlying, SELL_RESERVE],
  ] as const) {
    const batcher = await viem.getContractAt('PancakeSwapBatcher', batcherAddress);
    if ((await batcher.read.reserveLowerBound()) > 0n) continue;
    await done(await deployer.writeContract({ address: token, abi: erc20, functionName: 'mint', args: [me, amount] }));
    await done(await deployer.writeContract({ address: token, abi: erc20, functionName: 'approve', args: [batcherAddress, amount] }));
    await done(await batcher.write.addReserve([amount]));
    log(`${s.symbol} noise reserve added to ${batcherAddress}`);
  }

  // ------------------------------------------------------------ PancakeSwap v2 pool at the Hyperliquid price
  let pair = getAddress(await pc.readContract({ address: factory, abi: factoryAbi, functionName: 'getPair', args: [usdc, s.underlying] }));
  const [r0] = pair === zeroAddress ? [0n] : await pc.readContract({ address: pair, abi: pairAbi, functionName: 'getReserves' });
  if (r0 === 0n) {
    const shares = parseUnits((50_000 / price).toFixed(12), 18);
    for (const [token, amount] of [
      [usdc, POOL_USDC],
      [s.underlying, shares],
    ] as const) {
      const have = await pc.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [me] });
      if (have < amount) await done(await deployer.writeContract({ address: token, abi: erc20, functionName: 'mint', args: [me, amount - have] }));
      const allowance = await pc.readContract({ address: token, abi: erc20, functionName: 'allowance', args: [me, router] });
      if (allowance < amount) await done(await deployer.writeContract({ address: token, abi: erc20, functionName: 'approve', args: [router, maxUint256] }));
    }
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
    await done(
      await deployer.writeContract({
        address: router,
        abi: routerAbi,
        functionName: 'addLiquidity',
        args: [usdc, s.underlying, POOL_USDC, shares, POOL_USDC, shares, me, deadline],
      }),
    );
    pair = getAddress(await pc.readContract({ address: factory, abi: factoryAbi, functionName: 'getPair', args: [usdc, s.underlying] }));
    log(`${s.symbol} pool ${pair}: 50,000 USDC and ${(50_000 / price).toFixed(4)} t${s.symbol} at $${price}`);
  }
  s.pair = pair;
  await save();
  log(`${s.symbol} done, ${(await spent()).toFixed(5)} tBNB spent so far`);
}

// ------------------------------------------------------------ first price round on each new market
// The keeper posts every minute once the backend lists these markets; one round now makes the oracle usable at once.
const unposted: Stock[] = [];
for (const s of stocks) if ((await feed.read.latestRound([BigInt(s.marketId)])) === 0n) unposted.push(s);
if (unposted.length > 0) {
  await done(
    await feed.write.post([
      unposted.map((s) => BigInt(s.marketId)),
      unposted.map((s) => BigInt(Math.round(priceOf(s.symbol) * 1e8))),
    ]),
  );
  log(`first price posted for markets ${unposted.map((s) => s.marketId).join(', ')}`);
}

await save();
log(`${txCount} transactions, ${(await spent()).toFixed(5)} tBNB spent`);
process.exit(0);
