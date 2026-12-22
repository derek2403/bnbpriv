// Live check of sponsored execution on BNB testnet, with throwaway keys only (never the keeper's key):
//   1. A throwaway sponsor key is made here and funded with 0.05 tBNB by the deployer (contracts/.env).
//   2. The backend's API runs in this process on port 4097 with that key as its keeper (no jobs: nothing else is
//      sent), a temporary gas book and a small reserve.
//   3. A fresh address that never holds BNB gets test USDC (public mint) and signs a batch: approve PancakeSwap v2,
//      swap USDC for WBNB; the fee is paid in USDC from its own balance. Its first batch carries its EIP-7702
//      authorization to the new SnapSubAccount (type 4). A second batch (already delegated) pays a transfer.
//   4. A third batch is paid from a gas account (feeToken zero, a GasSponsor signature by a throwaway main key);
//      the account is credited in-process (top-ups are checked by gas-dry-run.ts).
//   5. A one-time receive address sweeps 2 test USDC into the USDC relay through POST /receive/sweep, delegating to
//      the new code in the same transaction: the sweep path works with it.
// Run from backend/: node scripts/sponsor-live.ts   (spends about 0.05 tBNB of the deployer's, most of it left with
// the throwaway sponsor)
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
  parseGwei,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

const PORT = 4097;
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
const dir = mkdtempSync(join(tmpdir(), 'sponsor-live-'));
// Set before the backend's config loads: these win over backend/.env, so its keeper key is never read into use.
process.env.KEEPER_PRIVATE_KEY = sponsorKey;
process.env.PORT = String(PORT);
process.env.GAS_DB = join(dir, 'gas.json');
process.env.KEEPER_RESERVE_BNB = '0.005';

const { account } = await import('../src/config.ts');
if (getAddress(account.address) !== getAddress(sponsor.address)) throw new Error('the backend did not take the throwaway key: stopping');
log(`throwaway sponsor ${sponsor.address}; deployer ${deployer.address} (${formatEther(await pc.getBalance({ address: deployer.address }))} tBNB)`);
await mined(await dw.sendTransaction({ to: sponsor.address, value: parseEther('0.05'), ...(await fees()) }), 'fund sponsor');
log('sponsor funded with 0.05 tBNB');

const { startApi } = await import('../src/api.ts');
const { open: gasBook } = await import('../src/gas.ts');
const { GAS_DOMAIN, GAS_SPONSOR_TYPES } = await import('../src/gasBook.ts');
const { BATCH_TYPES, batchDigest, batchDomain } = await import('../src/sponsorRules.ts');
const { ASSETS, CONTRACTS } = await import('@snap/utils');
const server = startApi();
await new Promise((r) => setTimeout(r, 500));

const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));
async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : json(body) });
  const out = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(`${path} answered ${res.status}: ${out.error}`);
  return out;
}

const USDC = getAddress(ASSETS.USDC.underlying!);
const WBNB = getAddress(ASSETS.BNB.underlying!);
const ROUTER = getAddress(CONTRACTS.pancakeRouter);
const routerAbi = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[])',
  'function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])',
]);
const mintAbi = parseAbi(['function mint(address to, uint256 amount)']);
const usdcOf = (a: Address) => pc.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
const wbnbOf = (a: Address) => pc.readContract({ address: WBNB, abi: erc20Abi, functionName: 'balanceOf', args: [a] });
const now = () => BigInt(Math.floor(Date.now() / 1000));
const randomNonce = () => BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('hex')}`);

const txs: Record<string, Hex> = {};
try {
  const info = await call<{ code: Address; sponsor: Address; feeTokens: { symbol: string; perMillionGas: string }[] }>('GET', '/sponsor/info');
  if (getAddress(info.sponsor) !== sponsor.address) throw new Error('/sponsor/info names another sponsor');
  const code = getAddress(info.code);
  log(`/sponsor/info: code ${code}, per 1M gas ${info.feeTokens.map((t) => `${t.perMillionGas} ${t.symbol} units`).join(', ')}`);

  // ---------------------------------------------------------------- 1. a fresh address swaps USDC for WBNB
  const user = privateKeyToAccount(generatePrivateKey());
  await mined(await dw.writeContract({ address: USDC, abi: mintAbi, functionName: 'mint', args: [user.address, 20_000_000n], ...(await fees()) }), 'mint');
  log(`fresh address ${user.address} has 20 test USDC and ${formatEther(await pc.getBalance({ address: user.address }))} BNB`);

  const amountIn = 5_000_000n;
  const path = [USDC, WBNB];
  const out = (await pc.readContract({ address: ROUTER, abi: routerAbi, functionName: 'getAmountsOut', args: [amountIn, path] }))[1]!;
  const minOut = (out * 95n) / 100n;
  const calls = [
    { target: USDC, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ROUTER, amountIn] }) },
    { target: ROUTER, value: 0n, data: encodeFunctionData({ abi: routerAbi, functionName: 'swapExactTokensForTokens', args: [amountIn, minOut, path, user.address, now() + 600n] }) },
  ];
  const quote = await call<{ gas: string; needsAuthorization: boolean; authorizationNonce: number; fees: { symbol: string; fee: string; suggestedMaxFee: string }[] }>('POST', '/sponsor/quote', { address: user.address, calls });
  const usdcQuote = quote.fees.find((f) => f.symbol === 'USDC')!;
  log(`/sponsor/quote: ${quote.gas} gas, fee ${formatUnits(BigInt(usdcQuote.fee), 6)} USDC (cap ${formatUnits(BigInt(usdcQuote.suggestedMaxFee), 6)}), needs authorization ${quote.needsAuthorization}`);

  const sign = (who: typeof user, batch: { calls: typeof calls; submitter: Address; feeToken: Address; maxFee: bigint; nonce: bigint; deadline: bigint }) =>
    who.signTypedData({ domain: batchDomain(who.address), types: BATCH_TYPES, primaryType: 'Batch', message: batch });
  const batch1 = { calls, submitter: sponsor.address, feeToken: USDC, maxFee: BigInt(usdcQuote.suggestedMaxFee), nonce: randomNonce(), deadline: now() + 600n };
  const authorization = await user.signAuthorization({ chainId: 97, contractAddress: code, nonce: quote.authorizationNonce });
  const sponsorUsdc0 = await usdcOf(sponsor.address);
  const r1 = await call<{ hash: Hex; gasUsed: string; fee: string; delegated: boolean }>('POST', '/sponsor/execute', { address: user.address, batch: batch1, signature: await sign(user, batch1), authorization });
  txs.swap = r1.hash;
  const t1 = await pc.getTransaction({ hash: r1.hash });
  log(`swap sent: ${r1.hash} (type ${t1.type}, gas ${r1.gasUsed}, fee ${formatUnits(BigInt(r1.fee), 6)} USDC, delegated ${r1.delegated})`);
  const [bnb1, wbnb1, usdc1, codeNow] = await Promise.all([pc.getBalance({ address: user.address }), wbnbOf(user.address), usdcOf(user.address), pc.getCode({ address: user.address })]);
  if (bnb1 !== 0n) throw new Error('the address holds BNB');
  if (wbnb1 < minOut) throw new Error('the swap did not deliver WBNB');
  if (usdc1 !== 20_000_000n - amountIn - BigInt(r1.fee)) throw new Error('USDC balance off');
  if ((await usdcOf(sponsor.address)) - sponsorUsdc0 !== BigInt(r1.fee)) throw new Error('the sponsor was not paid the fee');
  if (codeNow?.toLowerCase() !== concat(['0xef0100', code]).toLowerCase()) throw new Error('not delegated to the new code');
  log(`after: 0 BNB, ${formatEther(wbnb1)} WBNB, ${formatUnits(usdc1, 6)} USDC; delegated to ${code}`);

  // ---------------------------------------------------------------- 2. already delegated: a plain type-2/legacy tx
  const batch2 = { calls: [{ target: USDC, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [deployer.address, 1_000_000n] }) }], submitter: sponsor.address, feeToken: USDC, maxFee: 200_000n, nonce: randomNonce(), deadline: now() + 600n };
  const r2 = await call<{ hash: Hex; gasUsed: string; fee: string; delegated: boolean }>('POST', '/sponsor/execute', { address: user.address, batch: batch2, signature: await sign(user, batch2) });
  txs.transfer = r2.hash;
  log(`transfer sent: ${r2.hash} (type ${(await pc.getTransaction({ hash: r2.hash })).type}, gas ${r2.gasUsed}, fee ${formatUnits(BigInt(r2.fee), 6)} USDC, delegated ${r2.delegated})`);
  // A replay of the same signed batch is refused before anything is sent.
  const replay = await fetch(`${API}/sponsor/execute`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: json({ address: user.address, batch: batch2, signature: await sign(user, batch2) }) });
  log(`replay of the transfer: ${replay.status} ${((await replay.json()) as { error: string }).error}`);
  if (replay.ok) throw new Error('a replay went through');

  // ---------------------------------------------------------------- 3. paid from a gas account
  const main = privateKeyToAccount(generatePrivateKey());
  gasBook().credit(main.address, `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}`, 1_000_000n); // 1 USD, in-process
  const batch3 = { calls: [{ target: USDC, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [deployer.address, 1_000_000n] }) }], submitter: sponsor.address, feeToken: zeroAddress as Address, maxFee: 0n, nonce: randomNonce(), deadline: now() + 600n };
  const pay = { main: main.address, account: user.address, batch: batchDigest(user.address, batch3), maxCost: 200_000n, nonce: randomNonce(), deadline: now() + 600n };
  const paySig = await main.signTypedData({ domain: GAS_DOMAIN, types: GAS_SPONSOR_TYPES, primaryType: 'GasSponsor', message: pay });
  const r3 = await call<{ hash: Hex; gasUsed: string; cost: string; balance: string }>('POST', '/sponsor/execute', {
    address: user.address, batch: batch3, signature: await sign(user, batch3),
    gasAccount: { main: main.address, maxCost: pay.maxCost, nonce: pay.nonce, deadline: pay.deadline, signature: paySig },
  });
  txs.gasAccount = r3.hash;
  log(`gas-account batch sent: ${r3.hash} (gas ${r3.gasUsed}, charged ${formatUnits(BigInt(r3.cost), 6)} USD, left ${formatUnits(BigInt(r3.balance), 6)} USD)`);
  const [bnbEnd, usdcEnd] = await Promise.all([pc.getBalance({ address: user.address }), usdcOf(user.address)]);
  if (bnbEnd !== 0n) throw new Error('the address holds BNB');
  log(`the address ends with ${formatEther(bnbEnd)} BNB, ${formatUnits(usdcEnd, 6)} USDC, ${formatEther(await wbnbOf(user.address))} WBNB`);

  // ---------------------------------------------------------------- 4. a receive sweep with the new code
  const { bscTestnet: fhevmBscTestnet, sepolia: fhevmSepolia } = await import('@fhevm/sdk/chains');
  const { createFhevmClient, setFhevmRuntimeConfig } = await import('@fhevm/sdk/viem');
  const { snapRelayAbi } = await import('@snap/utils/generated/abis');
  const relays = JSON.parse(readFileSync(new URL('../../utils/src/generated/relays-97.json', import.meta.url), 'utf8')) as { relay: Record<string, { address: Address }> };
  const relay = getAddress(relays.relay.USDC!.address);
  const recv = privateKeyToAccount(generatePrivateKey());
  const recipient = privateKeyToAccount(generatePrivateKey()).address; // a throwaway main the voucher is locked to
  await mined(await dw.writeContract({ address: USDC, abi: mintAbi, functionName: 'mint', args: [recv.address, 2_000_000n], ...(await fees()) }), 'mint');
  const maxFee = 300_000n;
  const amount = 2_000_000n - maxFee; // USDC wraps 1:1
  const secret = randomNonce();
  const lock = secret ^ (await pc.readContract({ address: relay, abi: snapRelayAbi, functionName: 'bindingOf', args: [recipient] }));
  setFhevmRuntimeConfig({});
  const fhevm = createFhevmClient({
    chain: fhevmBscTestnet,
    publicClient: pc,
    options: { keyVerification: { chain: fhevmSepolia, client: createPublicClient({ transport: http('https://ethereum-sepolia-rpc.publicnode.com') }) as PublicClient } },
  });
  await fhevm.ready;
  const enc = await fhevm.encryptValues({ values: [{ type: 'euint64', value: amount }, { type: 'euint64', value: lock }], contractAddress: relay, userAddress: recv.address });
  const [encryptedAmount, encryptedLock] = enc.encryptedValues as unknown as [Hex, Hex];
  const order = { relay, submitter: zeroAddress as Address, wrap: true, amount, encryptedAmount, encryptedLock, maxFee, nonce: randomNonce(), deadline: now() + 3_600n };
  const sweepTypes = {
    Sweep: [
      { name: 'relay', type: 'address' }, { name: 'submitter', type: 'address' }, { name: 'wrap', type: 'bool' }, { name: 'amount', type: 'uint256' },
      { name: 'encryptedAmount', type: 'bytes32' }, { name: 'encryptedLock', type: 'bytes32' }, { name: 'maxFee', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
    ],
  } as const;
  const sweepSig = await recv.signTypedData({ domain: batchDomain(recv.address), types: sweepTypes, primaryType: 'Sweep', message: order });
  const sweepAuth = await recv.signAuthorization({ chainId: 97, contractAddress: code, nonce: 0 });
  const rs = await call<{ hash: Hex }>('POST', '/receive/sweep', { address: recv.address, authorization: sweepAuth, sweep: order, inputProof: enc.inputProof, signature: sweepSig });
  txs.sweep = rs.hash;
  const sweepCode = await pc.getCode({ address: recv.address });
  if (sweepCode?.toLowerCase() !== concat(['0xef0100', code]).toLowerCase()) throw new Error('the receive address is not on the new code');
  log(`receive sweep sent: ${rs.hash}; the receive address runs the new code and holds ${formatEther(await pc.getBalance({ address: recv.address }))} BNB, ${formatUnits(await usdcOf(recv.address), 6)} USDC`);

  console.log(JSON.stringify({ ok: true, sponsor: sponsor.address, address: user.address, receive: recv.address, code, txs }));
} catch (error) {
  process.exitCode = 1;
  log(`FAILED: ${(error as Error).message.split('\n')[0]}`);
  console.log(JSON.stringify({ ok: false, txs }));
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
