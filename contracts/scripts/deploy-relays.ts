// Deploys a SnapRelay for every confidential token SNAP! lists besides USDC (whose relay deploy-snap.ts made):
// BNB (cWBNB), NVDA, TSLA and the stocks of contracts/deployments/stocks-97.json. Each is set up like the USDC relay:
// buckets of 8, the keeper as submitter, a relay fee of about 1 USD and a minimum public payout of about 5 USD for
// the 0.001 tBNB gas allowance (both in the token's units, from the PriceFeed price, two significant digits), and
// a 0.02 tBNB gas float.
//
// Idempotent: a relay already in contracts/deployments/relays-97.json with code on chain and the right token is
// kept; fees are only set while unset (RELAYS_REPRICE=1 sets them again from current prices); the float is only
// topped up (back to 0.02) when under half of it. The file is rewritten after every deployment, so a run that stops
// halfway can simply be run again. Ends by checking every relay, USDC's included, on chain.
// Writes contracts/deployments/relays-97.json and its copy utils/src/generated/relays-97.json:
//   { chainId, relay: { <SYMBOL>: { address, token, bucketSize, submitter, fee, minDeposit, gasPayout } } }
// fee and minDeposit are in the token's units (6 decimals, every confidential wrapper), gasPayout in wei, all as
// decimal strings.
//
// Run: npx hardhat run scripts/deploy-relays.ts --network bscTestnet
// Needs in contracts/.env: DEPLOYER_PRIVATE_KEY, BSC_TESTNET_RPC_URL, KEEPER_ADDRESS (the backend's address, which
// submits relay withdrawals). Optional: RELAYS_MAX_BNB (default 0.6), the most tBNB this run may spend (gas and
// floats) before it stops; RELAYS_DRY_RUN=1 to print the plan and check what exists without sending anything.
import { mkdir, readFile, writeFile } from 'node:fs/promises';

import dotenv from 'dotenv';
import { network } from 'hardhat';
import { formatEther, formatUnits, getAddress, parseEther, toFunctionSelector, zeroAddress, type Address, type Hex } from 'viem';

dotenv.config({ path: new URL('../.env', import.meta.url).pathname, quiet: true });

const BUCKET_SIZE = 8n;
// No gas allowance: accounts' gas is sponsored over EIP-7702 (fee in their USDC or WBNB, or the gas account), so relays send no BNB.
const GAS_PAYOUT = 0n;
const FLOAT = GAS_PAYOUT > 0n ? parseEther('0.02') : 0n;
const FEE_USD = 1;
const MIN_DEPOSIT_USD = 5;
const TOKEN_DECIMALS = 6; // every confidential wrapper (ERC-7984) has 6 decimals
/** What SnapRelay calls on its token; a wrapper without them (an older OpenZeppelin API) can't back a relay. */
const NEEDED = [
  'function confidentialTransfer(address,bytes32) returns (bytes32)',
  'function confidentialTransferFrom(address,address,bytes32) returns (bytes32)',
  'function unwrap(address,address,bytes32,bytes) returns (bytes32)',
  'function unwrapAmount(bytes32) view returns (bytes32)',
].map((sig) => ({ sig, selector: toFunctionSelector(sig).slice(2) }));

type Relay = {
  address: Address;
  token: Address;
  bucketSize: number;
  submitter: Address;
  fee: string;
  minDeposit: string;
  gasPayout: string;
};
type Token = { symbol: string; confidential: Address; market: number | null };

const { viem } = await network.create();
const pc = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
if ((await pc.getChainId()) !== 97) throw new Error('This script targets BNB testnet (97).');
const me = getAddress(deployer.account.address);
const keeper = getAddress(process.env.KEEPER_ADDRESS!);
const budget = parseEther(process.env.RELAYS_MAX_BNB ?? '0.6');
const dryRun = process.env.RELAYS_DRY_RUN === '1';
const reprice = process.env.RELAYS_REPRICE === '1';

const root = new URL('../../', import.meta.url);
const readJson = async (path: string) => JSON.parse(await readFile(new URL(path, root), 'utf8'));
const snap = await readJson('contracts/deployments/snap-97.json');
const stocksFile = await readJson('contracts/deployments/stocks-97.json');
const tokens: Token[] = [
  ...snap.reused.tokens.map((t: { symbol: string; confidential: string; market: number | null }) => ({
    symbol: t.symbol,
    confidential: getAddress(t.confidential),
    market: t.market,
  })),
  ...stocksFile.stocks.map((s: { symbol: string; confidential: string; marketId: number }) => ({
    symbol: s.symbol,
    confidential: getAddress(s.confidential),
    market: s.marketId,
  })),
];

const outFile = new URL('contracts/deployments/relays-97.json', root);
const copyFile = new URL('utils/src/generated/relays-97.json', root);
const existing: { relay?: Record<string, Relay> } = JSON.parse(await readFile(outFile, 'utf8').catch(() => '{}'));
const relays: Record<string, Relay> = { ...existing.relay };
// USDC's relay comes from deploy-snap.ts (fees set there: 1 USDC, 0.001 BNB of gas, 5 USDC minimum).
const usdc = snap.relay.USDC;
relays.USDC ??= {
  address: getAddress(usdc.address),
  token: tokens.find((t) => t.symbol === 'USDC')!.confidential,
  bucketSize: usdc.bucketSize,
  submitter: getAddress(usdc.submitter),
  fee: '0',
  minDeposit: '0',
  gasPayout: '0',
};
const save = async () => {
  if (dryRun) return;
  const ordered = Object.fromEntries(tokens.filter((t) => relays[t.symbol]).map((t) => [t.symbol, relays[t.symbol]]));
  const json = `${JSON.stringify({ chainId: 97, relay: ordered }, null, 2)}\n`;
  await writeFile(outFile, json);
  await mkdir(new URL('utils/src/generated/', root), { recursive: true });
  await writeFile(copyFile, json);
};

// Counted from receipts and values sent, not the balance, so a top-up arriving mid-run does not hide what was spent.
let spentWei = 0n;
let txCount = 0;
const guard = (next = 0n) => {
  if (spentWei + next > budget) {
    throw new Error(`stopping: ${formatEther(spentWei)} tBNB spent, ${formatEther(next)} more would pass the ${formatEther(budget)} tBNB budget`);
  }
};
const done = async (hash: Hex, value = 0n) => {
  const r = await pc.waitForTransactionReceipt({ hash });
  txCount++;
  spentWei += r.gasUsed * r.effectiveGasPrice + value;
  if (r.status !== 'success') throw new Error(`failed ${hash}`);
};
const has = async (a: Address | undefined) => !!a && a !== zeroAddress && ((await pc.getCode({ address: a })) ?? '0x') !== '0x';
const log = (s: string) => console.log(s);

/** Two significant digits, in token units: 0.0016667 BNB -> 0.0017 BNB. */
const round2 = (units: number): bigint => {
  if (!(units > 0) || !Number.isFinite(units)) throw new Error(`bad amount ${units}`);
  const scale = 10 ** Math.max(0, Math.floor(Math.log10(units)) - 1);
  return BigInt(Math.max(1, Math.round(units / scale))) * BigInt(scale);
};
const feed = await viem.getContractAt('PriceFeed', getAddress(snap.reused.priceFeed));
/** USD price, from the PriceFeed (8 decimals) the keeper posts to; 1 for USDC. */
const priceOf = async (t: Token): Promise<number> => {
  if (t.market === null) return 1;
  const [, r] = await feed.read.latest([BigInt(t.market)]);
  const age = Date.now() / 1000 - Number(r.timestamp);
  if (age > 7 * 86_400) throw new Error(`${t.symbol}: PriceFeed market ${t.market} price is ${Math.round(age / 86_400)} days old`);
  return Number(r.price) / 1e8;
};
const usdIn = (usd: number, price: number) => round2((usd / price) * 10 ** TOKEN_DECIMALS);

const startBalance = await pc.getBalance({ address: me });
log(`deployer ${me}, balance ${formatEther(startBalance)} tBNB, keeper ${keeper}, budget ${formatEther(budget)} tBNB${dryRun ? ' (dry run)' : ''}`);

const skipped: string[] = [];
for (const t of tokens) {
  if (t.symbol === 'USDC') continue;
  guard();
  const price = await priceOf(t);
  const fee = usdIn(FEE_USD, price);
  const minDeposit = usdIn(MIN_DEPOSIT_USD, price);
  const plan = `fee ${formatUnits(fee, TOKEN_DECIMALS)} ${t.symbol}, min ${formatUnits(minDeposit, TOKEN_DECIMALS)} ${t.symbol} at $${price}`;

  // The relay calls the token's ERC-7984 transfer and unwrap API (OpenZeppelin confidential-contracts 0.4+).
  const code = (await pc.getCode({ address: t.confidential })) ?? '0x';
  const missing = NEEDED.filter((n) => !code.includes(n.selector)).map((n) => n.sig);
  if (missing.length) {
    log(`${t.symbol}: SKIPPED, token ${t.confidential} lacks ${missing.join('; ')}`);
    skipped.push(t.symbol);
    continue;
  }

  let r: Relay | undefined = relays[t.symbol];
  if (r && !(await has(r.address))) r = undefined;
  if (r) {
    const onChainToken = getAddress(await (await viem.getContractAt('SnapRelay', r.address)).read.token());
    if (onChainToken !== t.confidential) throw new Error(`${t.symbol}: relay ${r.address} is for token ${onChainToken}, not ${t.confidential}`);
  }
  if (!r) {
    if (dryRun) {
      log(`${t.symbol}: would deploy a relay (${plan})`);
      continue;
    }
    const { contract, deploymentTransaction } = await viem.sendDeploymentTransaction('SnapRelay', [t.confidential, BUCKET_SIZE, keeper]);
    await done(deploymentTransaction.hash);
    r = {
      address: getAddress(contract.address),
      token: t.confidential,
      bucketSize: Number(BUCKET_SIZE),
      submitter: keeper,
      fee: '0',
      minDeposit: '0',
      gasPayout: '0',
    };
    relays[t.symbol] = r;
    await save();
    log(`${t.symbol}: SnapRelay ${r.address}`);
  }
  const relay = await viem.getContractAt('SnapRelay', r.address);

  const [curFee, curGas, curMin] = await Promise.all([relay.read.relayFee(), relay.read.gasAllowance(), relay.read.minGasPayout()]);
  if (curFee === 0n || reprice) {
    if (dryRun) log(`${t.symbol}: would set fees (${plan})`);
    else {
      guard();
      await done(await relay.write.setFees([fee, GAS_PAYOUT, minDeposit]));
      log(`${t.symbol}: fees set (${plan})`);
    }
  } else {
    log(`${t.symbol}: fees already set (${formatUnits(curFee, TOKEN_DECIMALS)} ${t.symbol}, ${formatEther(curGas)} tBNB, min ${formatUnits(curMin, TOKEN_DECIMALS)} ${t.symbol}); now would be ${plan}`);
  }

  const float = await pc.getBalance({ address: r.address });
  if (float < FLOAT / 2n) {
    const topUp = FLOAT - float;
    if (dryRun) log(`${t.symbol}: would send ${formatEther(topUp)} tBNB of gas float`);
    else {
      guard(topUp);
      await done(await deployer.sendTransaction({ to: r.address, value: topUp }), topUp);
      log(`${t.symbol}: gas float topped up by ${formatEther(topUp)} tBNB`);
    }
  }
}

// ---------------------------------------------------------------- check every relay on chain, and record what it holds
let bad = 0;
log('\nrelay checks:');
for (const t of tokens) {
  const r = relays[t.symbol];
  if (!r) continue;
  const problems: string[] = [];
  if (!(await has(r.address))) problems.push('no code');
  else {
    const relay = await viem.getContractAt('SnapRelay', r.address);
    const [token, bucketSize, submitter, fee, gas, min, owner, float] = await Promise.all([
      relay.read.token(),
      relay.read.bucketSize(),
      relay.read.submitter(),
      relay.read.relayFee(),
      relay.read.gasAllowance(),
      relay.read.minGasPayout(),
      relay.read.owner(),
      pc.getBalance({ address: r.address }),
    ]);
    if (getAddress(token) !== t.confidential) problems.push(`token ${token}`);
    if (bucketSize !== BUCKET_SIZE) problems.push(`bucket size ${bucketSize}`);
    if (getAddress(submitter) !== keeper) problems.push(`submitter ${submitter}`);
    if (fee === 0n) problems.push('no relay fee');
    if (gas !== GAS_PAYOUT) problems.push(`gas payout ${formatEther(gas)} tBNB`);
    if (min === 0n) problems.push('no minimum payout for gas');
    if (gas > 0n && float < gas) problems.push(`gas float ${formatEther(float)} tBNB, under one payout`);
    Object.assign(r, {
      token: getAddress(token),
      bucketSize: Number(bucketSize),
      submitter: getAddress(submitter),
      fee: fee.toString(),
      minDeposit: min.toString(),
      gasPayout: gas.toString(),
    });
    log(
      `${problems.length ? 'BAD ' : 'ok  '}${t.symbol.padEnd(6)} ${r.address} bucket ${bucketSize} fee ${formatUnits(fee, TOKEN_DECIMALS)} min ${formatUnits(min, TOKEN_DECIMALS)} gas ${formatEther(gas)} float ${formatEther(float)} tBNB owner ${getAddress(owner) === me ? 'deployer' : owner}${problems.length ? ` -- ${problems.join(', ')}` : ''}`,
    );
  }
  if (problems.length) bad++;
}
await save();

const missing = tokens.filter((t) => !relays[t.symbol]).map((t) => t.symbol);
log(`\n${txCount} transactions, ${formatEther(spentWei)} tBNB spent (gas and floats), deployer balance ${formatEther(await pc.getBalance({ address: me }))} tBNB`);
if (skipped.length) log(`skipped (token API too old for SnapRelay): ${skipped.join(', ')}`);
if (missing.length) log(`no relay: ${missing.join(', ')}`);
if (bad) {
  process.exitCode = 1;
  log(`${bad} relay(s) failed the checks`);
}
