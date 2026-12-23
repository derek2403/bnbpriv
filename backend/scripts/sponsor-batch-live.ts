// Live check, on BNB testnet, that the sponsor takes the batches the app now sends as ONE transaction each, with
// throwaway keys only (never the keeper's key):
//   setup  A throwaway sponsor key is made here and funded with 0.05 tBNB by the deployer (contracts/.env). The
//          backend's API runs in this process on port 4097 (or LIVE_PORT) with that key as its keeper (no jobs: nothing else is
//          sent), a temporary gas book and a small reserve.
//   (a)    A fresh account that never holds BNB gets test USDC and a second relay token (minted by the deployer)
//          and moves both into their relays in ONE batch carrying its EIP-7702 authorization: per token approve,
//          wrap, setOperator, relay deposit (Zama-encrypted for each relay), the fee paid in USDC. Its gas, and the
//          gas it was charged, are compared with the 6M cap.
//   (b)    WBNB arriving at the account is turned into BNB, paid in WBNB: withdraw(payout - maxFee) leaves the fee.
//   (c)    /sponsor/quote only (nothing sent): a Venus vUSDC approve + mint, and a PancakeSwap v3 swap.
//   (d)    /sponsor/quote of a batch over the cap (a wrap and 14 relay deposits) answers 400 { code: 'too-much-gas' }.
//   (e)    The account's BNB goes back to the deployer as a plain value call in a sponsored batch, paid in USDC.
//   end    What the throwaway sponsor has left goes back to the deployer.
// Prints gas numbers, addresses and hashes only, never keys.
// Run from backend/: node scripts/sponsor-batch-live.ts   (spends about 0.01 tBNB of the deployer's in gas; most of
// the 0.05 comes back)
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

import {
  concat,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  getAddress,
  http,
  parseAbi,
  parseEther,
  parseEventLogs,
  parseGwei,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

/** The local API's port: 4097, or LIVE_PORT (another port when 4097 is taken). */
const PORT = Number(process.env.LIVE_PORT || 4097);
const API = `http://localhost:${PORT}`;
const t0 = Date.now();
const log = (m: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s  ${m}`);

// The deployer funds the throwaway keys; read from contracts/.env without putting it in process.env.
const contractsEnv = parseEnv(readFileSync(new URL('../../contracts/.env', import.meta.url), 'utf8'));
const deployerKey = contractsEnv.DEPLOYER_PRIVATE_KEY;
const rpc = contractsEnv.BSC_TESTNET_RPC_URL || 'https://bsc-testnet-rpc.publicnode.com';
if (!deployerKey) throw new Error('contracts/.env needs DEPLOYER_PRIVATE_KEY');
const deployer = privateKeyToAccount((deployerKey.startsWith('0x') ? deployerKey : `0x${deployerKey}`) as Hex);
const pc = createPublicClient({ chain: bscTestnet, transport: http(rpc), pollingInterval: 1_000 }) as PublicClient;
const dw = createWalletClient({ chain: bscTestnet, transport: http(rpc), account: deployer });
const minTip = parseGwei('0.2');
const fees = async () => {
  const doubled = 2n * (await pc.getGasPrice());
  return { maxFeePerGas: doubled > minTip ? doubled : minTip, maxPriorityFeePerGas: minTip };
};
const mined = async (hash: Hex, what: string) => {
  const r = await pc.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${what} failed: ${hash}`);
  return r;
};

// ---------------------------------------------------------------- the throwaway sponsor and the local API

const sponsorKey = generatePrivateKey();
const sponsor = privateKeyToAccount(sponsorKey);
const dir = mkdtempSync(join(tmpdir(), 'sponsor-batch-live-'));
// Set before the backend's config loads: these win over backend/.env, so its keeper key is never read into use.
process.env.KEEPER_PRIVATE_KEY = sponsorKey;
process.env.PORT = String(PORT);
process.env.GAS_DB = join(dir, 'gas.json');
process.env.KEEPER_RESERVE_BNB = '0.005';
delete process.env.SPONSOR_MAX_GAS; // the default cap (6M) is what this checks

const { account } = await import('../src/config.ts');
if (getAddress(account.address) !== getAddress(sponsor.address)) throw new Error('the backend did not take the throwaway key: stopping');
log(`throwaway sponsor ${sponsor.address}; deployer ${deployer.address} (${formatEther(await pc.getBalance({ address: deployer.address }))} tBNB)`);
await mined(await dw.sendTransaction({ to: sponsor.address, value: parseEther('0.05'), ...(await fees()) }), 'fund sponsor');
log('sponsor funded with 0.05 tBNB');

const { startApi } = await import('../src/api.ts');
const { BATCH_TYPES, batchDomain } = await import('../src/sponsorRules.ts');
const { ASSETS } = await import('@snap/utils');
const { confidentialAssetAbi, snapRelayAbi } = await import('@snap/utils/generated/abis');
const server = startApi();
await new Promise((r) => setTimeout(r, 500));

const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));
type Answer<T> = { status: number; body: T & { error?: string; code?: string } };
async function ask<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Answer<T>> {
  const res = await fetch(`${API}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : json(body) });
  return { status: res.status, body: (await res.json()) as T & { error?: string; code?: string } };
}
async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const { status, body: out } = await ask<T>(method, path, body);
  if (status !== 200) throw new Error(`${path} answered ${status}: ${out.error}`);
  return out;
}

const USDC = getAddress(ASSETS.USDC.underlying!);
const WBNB = getAddress(ASSETS.BNB.underlying!);
const relays = JSON.parse(readFileSync(new URL('../../utils/src/generated/relays-97.json', import.meta.url), 'utf8')) as { relay: Record<string, { address: Address }> };
const mintAbi = parseAbi(['function mint(address to, uint256 amount)']);
const wbnbAbi = parseAbi(['function deposit() payable', 'function withdraw(uint256 wad)', 'function transfer(address to, uint256 amount) returns (bool)']);
const balanceOf = (token: Address, a: Address) => pc.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
const now = () => BigInt(Math.floor(Date.now() / 1000));
const randomNonce = () => BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('hex')}`);

interface Quote {
  gas: string;
  needsAuthorization: boolean;
  authorizationNonce: number | null;
  fees: { symbol: string; token: Address; fee: string; suggestedMaxFee: string }[];
}
interface Executed {
  hash: Hex;
  gasUsed: string;
  gasCharged: string;
  fee: string;
  feeToken: Address;
  delegated: boolean;
}
type Call = { target: Address; value: bigint; data: Hex };
const user = privateKeyToAccount(generatePrivateKey());
const sign = (batch: { calls: Call[]; submitter: Address; feeToken: Address; maxFee: bigint; nonce: bigint; deadline: bigint }) =>
  user.signTypedData({ domain: batchDomain(user.address), types: BATCH_TYPES, primaryType: 'Batch', message: batch });
const quoteOf = (calls: Call[]) => call<Quote>('POST', '/sponsor/quote', { address: user.address, calls });
/** Signs `calls` for the sponsor with the fee in `symbol`, capped at the quote's suggested max, and sends them. */
async function execute(calls: Call[], symbol: 'USDC' | 'WBNB', q: Quote, maxFee?: bigint): Promise<Executed> {
  const f = q.fees.find((x) => x.symbol === symbol)!;
  const batch = { calls, submitter: sponsor.address, feeToken: getAddress(f.token), maxFee: maxFee ?? BigInt(f.suggestedMaxFee), nonce: randomNonce(), deadline: now() + 600n };
  const authorization = q.needsAuthorization ? await user.signAuthorization({ chainId: 97, contractAddress: code, nonce: q.authorizationNonce! }) : undefined;
  return call<Executed>('POST', '/sponsor/execute', { address: user.address, batch, signature: await sign(batch), authorization });
}

let code: Address = zeroAddress;
const results: Record<string, unknown> = {};
const txs: Record<string, Hex> = {};
try {
  const info = await call<{ code: Address; sponsor: Address; maxGas: string; maxCalls: number; feeTokens: { symbol: string; perMillionGas: string }[] }>('GET', '/sponsor/info');
  if (getAddress(info.sponsor) !== sponsor.address) throw new Error('/sponsor/info names another sponsor');
  if (info.maxGas !== '6000000') throw new Error(`/sponsor/info says maxGas ${info.maxGas}, not 6000000`);
  code = getAddress(info.code);
  const MAX_GAS = BigInt(info.maxGas);
  log(`/sponsor/info: code ${code}, maxGas ${info.maxGas}, maxCalls ${info.maxCalls}, per 1M gas ${info.feeTokens.map((t) => `${t.perMillionGas} ${t.symbol} units`).join(', ')}`);

  // ---------------------------------------------------------------- (a) two tokens into their relays, one batch
  // The second token: the first stock whose test token the deployer can mint.
  let second: 'NVDA' | 'TSLA' | undefined;
  for (const s of ['NVDA', 'TSLA'] as const) {
    const ok = await pc.simulateContract({ address: getAddress(ASSETS[s].underlying!), abi: mintAbi, functionName: 'mint', args: [user.address, 1n], account: deployer }).then(() => true, () => false);
    if (ok && relays.relay[s]) {
      second = s;
      break;
    }
  }
  if (!second) throw new Error('the deployer can mint neither test NVDA nor TSLA');
  const tokens = [
    { symbol: 'USDC' as const, mint: 20_000_000n, move: 6_000_000n },
    { symbol: second, mint: parseEther('0.1'), move: parseEther('0.05') },
  ].map((t) => {
    const a = ASSETS[t.symbol];
    return { ...t, underlying: getAddress(a.underlying!), confidential: getAddress(a.confidential), relay: getAddress(relays.relay[t.symbol]!.address), rate: 10n ** BigInt((a.underlyingDecimals ?? a.decimals) - a.decimals) };
  });
  for (const t of tokens) {
    await mined(await dw.writeContract({ address: t.underlying, abi: mintAbi, functionName: 'mint', args: [user.address, t.mint], ...(await fees()) }), `mint ${t.symbol}`);
  }
  log(`fresh account ${user.address}: ${formatUnits(tokens[0]!.mint, 6)} USDC, ${formatEther(tokens[1]!.mint)} ${second}, ${formatEther(await pc.getBalance({ address: user.address }))} BNB`);

  // Zama encryption, one input proof per relay, made for the relay and the account (the caller of deposit).
  const { bscTestnet: fhevmBscTestnet, sepolia: fhevmSepolia } = await import('@fhevm/sdk/chains');
  const { createFhevmClient, setFhevmRuntimeConfig } = await import('@fhevm/sdk/viem');
  setFhevmRuntimeConfig({});
  const fhevm = createFhevmClient({
    chain: fhevmBscTestnet,
    publicClient: pc,
    options: { keyVerification: { chain: fhevmSepolia, client: createPublicClient({ transport: http('https://ethereum-sepolia-rpc.publicnode.com') }) as PublicClient } },
  });
  await fhevm.ready;
  const recipient = privateKeyToAccount(generatePrivateKey()).address; // a throwaway main the vouchers are locked to
  const tEnc = Date.now();
  const encrypted = await Promise.all(
    tokens.map(async (t) => {
      const lock = randomNonce() ^ (await pc.readContract({ address: t.relay, abi: snapRelayAbi, functionName: 'bindingOf', args: [recipient] }));
      const enc = await fhevm.encryptValues({ values: [{ type: 'euint64', value: t.move / t.rate }, { type: 'euint64', value: lock }], contractAddress: t.relay, userAddress: user.address });
      const [amount, encLock] = enc.encryptedValues as unknown as [Hex, Hex];
      return { amount, lock: encLock, inputProof: enc.inputProof as Hex };
    }),
  );
  log(`encrypted ${tokens.length} amounts in parallel in ${((Date.now() - tEnc) / 1000).toFixed(1)} s`);
  const until = Number(now()) + 365 * 86_400;
  const moveCalls: Call[] = tokens.flatMap((t, i) => [
    { target: t.underlying, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [t.confidential, t.move] }) },
    { target: t.confidential, value: 0n, data: encodeFunctionData({ abi: confidentialAssetAbi, functionName: 'wrap', args: [user.address, t.move] }) },
    { target: t.confidential, value: 0n, data: encodeFunctionData({ abi: confidentialAssetAbi, functionName: 'setOperator', args: [t.relay, until] }) },
    { target: t.relay, value: 0n, data: encodeFunctionData({ abi: snapRelayAbi, functionName: 'deposit', args: [encrypted[i]!.amount, encrypted[i]!.lock, encrypted[i]!.inputProof] }) },
  ]);
  const qa = await quoteOf(moveCalls);
  if (!qa.needsAuthorization || qa.authorizationNonce !== 0) throw new Error('a fresh account should need an authorization at nonce 0');
  log(`(a) quote: ${moveCalls.length} calls, ${qa.gas} gas (${((Number(qa.gas) / Number(MAX_GAS)) * 100).toFixed(0)}% of the cap), fee ${formatUnits(BigInt(qa.fees[0]!.fee), 6)} USDC`);
  const sponsorUsdc0 = await balanceOf(USDC, sponsor.address);
  const ra = await execute(moveCalls, 'USDC', qa);
  txs.moveBack = ra.hash;
  const [txa, receiptA] = await Promise.all([pc.getTransaction({ hash: ra.hash }), pc.getTransactionReceipt({ hash: ra.hash })]);
  const deposits = parseEventLogs({ abi: snapRelayAbi, eventName: 'Deposited', logs: receiptA.logs }).filter((l) => getAddress(l.args.depositor) === user.address);
  const depositedAt = new Set(deposits.map((l) => getAddress(l.address)));
  for (const t of tokens) if (!depositedAt.has(t.relay)) throw new Error(`no Deposited event from the ${t.symbol} relay`);
  if (getAddress(txa.from) !== sponsor.address) throw new Error('not sent by the sponsor');
  if (txa.type !== 'eip7702') throw new Error(`a first batch should be type 4, not ${txa.type}`);
  const [bnbA, usdcA, codeA] = await Promise.all([pc.getBalance({ address: user.address }), balanceOf(USDC, user.address), pc.getCode({ address: user.address })]);
  if (bnbA !== 0n) throw new Error('the account holds BNB');
  if (usdcA !== tokens[0]!.mint - tokens[0]!.move - BigInt(ra.fee)) throw new Error('USDC balance off');
  if ((await balanceOf(USDC, sponsor.address)) - sponsorUsdc0 !== BigInt(ra.fee)) throw new Error('the sponsor was not paid the fee');
  if (codeA?.toLowerCase() !== concat(['0xef0100', code]).toLowerCase()) throw new Error('not delegated to SnapSubAccount');
  if (BigInt(ra.gasCharged) > MAX_GAS) throw new Error('charged over the cap');
  results.a = {
    calls: moveCalls.length,
    tokens: tokens.map((t) => t.symbol),
    quoteGas: qa.gas,
    gasUsed: ra.gasUsed,
    gasCharged: ra.gasCharged,
    capShare: Number(ra.gasCharged) / Number(MAX_GAS),
    feeUsdc: formatUnits(BigInt(ra.fee), 6),
    deposits: deposits.map((l) => ({ relay: l.address, index: l.args.index.toString() })),
  };
  log(`(a) sent ${ra.hash}: type 4 from the sponsor, ${deposits.length} deposits (${deposits.map((l) => `#${l.args.index}`).join(', ')}), gas used ${ra.gasUsed}, charged ${ra.gasCharged} of ${MAX_GAS}, fee ${formatUnits(BigInt(ra.fee), 6)} USDC; account BNB 0`);

  // ---------------------------------------------------------------- (b) WBNB arrives: unwrap it, paid in WBNB
  const payout = parseEther('0.002');
  await mined(await dw.writeContract({ address: WBNB, abi: wbnbAbi, functionName: 'deposit', value: payout, ...(await fees()) }), 'wrap BNB');
  await mined(await dw.writeContract({ address: WBNB, abi: wbnbAbi, functionName: 'transfer', args: [user.address, payout], ...(await fees()) }), 'send WBNB');
  const withdraw = (wei: bigint): Call => ({ target: WBNB, value: 0n, data: encodeFunctionData({ abi: wbnbAbi, functionName: 'withdraw', args: [wei] }) });
  const qb = await quoteOf([withdraw(payout)]);
  if (qb.needsAuthorization) throw new Error('the account is delegated already');
  const wbnbQuote = qb.fees.find((f) => f.symbol === 'WBNB')!;
  const maxFeeB = BigInt(wbnbQuote.suggestedMaxFee);
  // The fee comes out of what arrived: withdraw all of it but the most the fee may be.
  const rb = await execute([withdraw(payout - maxFeeB)], 'WBNB', qb, maxFeeB);
  txs.unwrap = rb.hash;
  const [bnbB, wbnbB] = await Promise.all([pc.getBalance({ address: user.address }), balanceOf(WBNB, user.address)]);
  if (bnbB !== payout - maxFeeB) throw new Error(`the account should hold ${payout - maxFeeB} wei of BNB, not ${bnbB}`);
  if (wbnbB !== maxFeeB - BigInt(rb.fee)) throw new Error('WBNB left off');
  results.b = { gasUsed: rb.gasUsed, gasCharged: rb.gasCharged, feeWbnb: formatEther(BigInt(rb.fee)), maxFeeWbnb: formatEther(maxFeeB), bnbAfter: formatEther(bnbB), wbnbLeft: formatEther(wbnbB) };
  log(`(b) sent ${rb.hash}: withdraw(payout - maxFee), gas used ${rb.gasUsed}, fee ${formatEther(BigInt(rb.fee))} WBNB of at most ${formatEther(maxFeeB)}; the account now holds ${formatEther(bnbB)} BNB and ${formatEther(wbnbB)} WBNB`);

  // ---------------------------------------------------------------- (c) quotes only: Venus and PancakeSwap v3
  const vUSDC = getAddress('0xD5C4C2e2facBEB59D0216D0595d63FcDc6F9A1a7');
  const venusUSDC = getAddress('0x16227D60f7a0e586C66B005219dfc887D13C9531');
  const venusAbi = parseAbi(['function allocateTo(address owner, uint256 value)', 'function mint(uint256 mintAmount) returns (uint256)']);
  const supply = 10_000_000n;
  const venusCalls: Call[] = [
    // Venus's test USDC has a public faucet: the batch takes some first, so the account needs none.
    { target: venusUSDC, value: 0n, data: encodeFunctionData({ abi: venusAbi, functionName: 'allocateTo', args: [user.address, supply] }) },
    { target: venusUSDC, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [vUSDC, supply] }) },
    { target: vUSDC, value: 0n, data: encodeFunctionData({ abi: venusAbi, functionName: 'mint', args: [supply] }) },
  ];
  const qv = await quoteOf(venusCalls);
  log(`(c) Venus allocateTo + approve + vUSDC mint: quote ${qv.gas} gas, fee ${formatUnits(BigInt(qv.fees[0]!.fee), 6)} USDC`);
  const v3Router = getAddress('0x1b81D678ffb9C0263b24A97847620C99d213eB14');
  const quoterV2 = getAddress('0xbC203d7f83677c7ed3F7acEc959963E7F4ECC5C2');
  const CAKE = getAddress('0x8d008B313C1d6C7fE2982F62d32Da7507cF43551');
  const quoterAbi = parseAbi([
    'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
  ]);
  const routerAbi = parseAbi([
    'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
  ]);
  const amountIn = parseEther('0.0001');
  let fee: number | undefined;
  let out = 0n;
  for (const f of [2500, 500, 10000, 100]) {
    const r = await pc
      .simulateContract({ address: quoterV2, abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [{ tokenIn: WBNB, tokenOut: CAKE, amountIn, fee: f, sqrtPriceLimitX96: 0n }] })
      .then((x) => x.result[0], () => 0n);
    if (r > 0n) {
      fee = f;
      out = r;
      break;
    }
  }
  if (fee === undefined) throw new Error('no PancakeSwap v3 WBNB/CAKE pool answers a quote');
  // Native BNB in (the router wraps it): the value comes from the account's own BNB, from (b).
  const swapCalls: Call[] = [
    { target: v3Router, value: amountIn, data: encodeFunctionData({ abi: routerAbi, functionName: 'exactInputSingle', args: [{ tokenIn: WBNB, tokenOut: CAKE, fee, recipient: user.address, deadline: now() + 600n, amountIn, amountOutMinimum: (out * 95n) / 100n, sqrtPriceLimitX96: 0n }] }) },
  ];
  const qs = await quoteOf(swapCalls);
  results.c = { venusGas: qv.gas, v3SwapGas: qs.gas, v3Fee: fee };
  log(`(c) PancakeSwap v3 exactInputSingle BNB -> CAKE (fee ${fee}): quote ${qs.gas} gas, fee ${formatUnits(BigInt(qs.fees[0]!.fee), 6)} USDC`);

  // ---------------------------------------------------------------- (d) over the cap: too-much-gas
  // Quotes simulate only, so this costs nothing: wrap 1.4 USDC, then 14 relay deposits of 0.1 USDC (one input proof,
  // used 14 times), 16 calls: about 7.7M gas.
  const usdc = tokens[0]!;
  const each = 100_000n;
  const many = 14;
  const encD = await fhevm.encryptValues({ values: [{ type: 'euint64', value: each }, { type: 'euint64', value: randomNonce() }], contractAddress: usdc.relay, userAddress: user.address });
  const [amountD, lockD] = encD.encryptedValues as unknown as [Hex, Hex];
  const depositD: Call = { target: usdc.relay, value: 0n, data: encodeFunctionData({ abi: snapRelayAbi, functionName: 'deposit', args: [amountD, lockD, encD.inputProof as Hex] }) };
  const overCap: Call[] = [
    { target: USDC, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [usdc.confidential, each * BigInt(many)] }) },
    { target: usdc.confidential, value: 0n, data: encodeFunctionData({ abi: confidentialAssetAbi, functionName: 'wrap', args: [user.address, each * BigInt(many)] }) },
    ...Array<Call>(many).fill(depositD),
  ];
  const big = await ask<{ gas: string; maxGas: string }>('POST', '/sponsor/quote', { address: user.address, calls: overCap });
  if (big.status !== 400 || big.body.code !== 'too-much-gas') throw new Error(`${many} deposits should be too-much-gas, got ${big.status} ${json(big.body)}`);
  results.d = { calls: overCap.length, gas: big.body.gas, maxGas: big.body.maxGas };
  log(`(d) ${overCap.length} calls (wrap + ${many} relay deposits): 400 too-much-gas, ${big.body.gas} gas, cap ${big.body.maxGas}: "${big.body.error}"`);

  // ---------------------------------------------------------------- (e) BNB back to the deployer, paid in USDC
  const bnbE = await pc.getBalance({ address: user.address });
  const back: Call[] = [{ target: deployer.address, value: bnbE, data: '0x' }];
  const re = await execute(back, 'USDC', await quoteOf(back));
  txs.bnbBack = re.hash;
  if ((await pc.getBalance({ address: user.address })) !== 0n) throw new Error('the account still holds BNB');
  results.e = { gasUsed: re.gasUsed, gasCharged: re.gasCharged, feeUsdc: formatUnits(BigInt(re.fee), 6), bnbReturned: formatEther(bnbE) };
  log(`(e) sent ${re.hash}: ${formatEther(bnbE)} BNB back to the deployer as a value call, gas used ${re.gasUsed}, fee ${formatUnits(BigInt(re.fee), 6)} USDC; the account holds 0 BNB`);

  console.log(JSON.stringify({ ok: true, sponsor: sponsor.address, account: user.address, code, txs, results }));
} catch (error) {
  process.exitCode = 1;
  log(`FAILED: ${(error as Error).message.split('\n')[0]}`);
  console.log(JSON.stringify({ ok: false, account: user.address, txs, results }));
} finally {
  server.close();
  // What the throwaway sponsor has left goes back to the deployer.
  try {
    const left = await pc.getBalance({ address: sponsor.address });
    const sw = createWalletClient({ chain: bscTestnet, transport: http(rpc), account: sponsor });
    const price = (await fees()).maxFeePerGas;
    if (left > 21_000n * price) {
      const hash = await sw.sendTransaction({ to: deployer.address, value: left - 21_000n * price, gas: 21_000n, gasPrice: price });
      await pc.waitForTransactionReceipt({ hash });
      log(`returned ${formatEther(left - 21_000n * price)} tBNB to the deployer`);
    }
  } catch (error) {
    log(`could not return the sponsor's tBNB: ${(error as Error).message.split('\n')[0]}`);
  }
  rmSync(dir, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}
