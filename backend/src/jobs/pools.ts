// Keeps the PancakeSwap testnet pools behind the swap batchers near the oracle price. A batch trades only if the
// pool pays within the batcher's slippage allowance of the oracle (the sandwich guard), else it is cancelled and
// every deposit goes back. On testnet nobody else trades these pools, so as real prices move the pools drift
// past that allowance and every swap would cancel. Every few minutes this trades each pool back to the oracle:
// test USDC, NVDA and TSLA are minted (open mint); BNB is wrapped from the keeper's tBNB, a little at a time.
import { ASSETS, BATCHERS, CONTRACTS } from '@snap/utils';
import { maxUint256, parseAbi, type Address } from 'viem';

import { account, publicClient } from '../config.ts';
import { log, reason, send, sendValue } from '../tx.ts';

const EVERY_MS = Number(process.env.POOLS_EVERY_MS || 10 * 60_000);
/** Re-peg a pool once it is this far from the oracle (the batchers allow 3%). */
const THRESHOLD = Number(process.env.POOLS_THRESHOLD || 0.01);
/** At most this much tBNB is wrapped and sold per run, and never below the floor the faucet keeps. */
const MAX_BNB = Number(process.env.POOLS_MAX_BNB || 0.05);
const BNB_FLOOR = 0.35;

const routerAbi = parseAbi([
  'function factory() view returns (address)',
  'function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])',
]);
const factoryAbi = parseAbi(['function getPair(address, address) view returns (address)']);
const pairAbi = parseAbi(['function getReserves() view returns (uint112, uint112, uint32)', 'function token0() view returns (address)']);
const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address, address) view returns (uint256)',
  'function approve(address, uint256) returns (bool)',
  'function mint(address, uint256)',
]);
const batcherAbi = parseAbi(['function router() view returns (address)']);
const oracleAbi = parseAbi(['function quote(address tokenIn, address tokenOut, uint256 amountIn) view returns (bool fresh, uint256 amountOut)']);

let nextAt = 0;
const routers = new Map<Address, Address>();

export async function runPools() {
  if (process.env.POOLS === 'off' || Date.now() < nextAt) return;
  nextAt = Date.now() + EVERY_MS;
  for (const b of BATCHERS.filter((x) => x.from === 'USDC')) {
    try {
      await repeg(b.to, b.batcher);
    } catch (error) {
      log(`pools ${b.to}: ${reason(error)}`);
    }
  }
}

const units = (amount: number, decimals: number) => BigInt(Math.floor(amount * 10 ** Math.min(decimals, 12))) * 10n ** BigInt(Math.max(0, decimals - 12));

async function repeg(symbol: keyof typeof ASSETS, batcher: Address) {
  const usdc = ASSETS.USDC.underlying;
  const token = ASSETS[symbol].underlying;
  const du = ASSETS.USDC.underlyingDecimals;
  const dt = ASSETS[symbol].underlyingDecimals;

  let router = routers.get(batcher);
  if (!router) routers.set(batcher, (router = await publicClient.readContract({ address: batcher, abi: batcherAbi, functionName: 'router' })));
  const factory = await publicClient.readContract({ address: router, abi: routerAbi, functionName: 'factory' });
  const pair = await publicClient.readContract({ address: factory, abi: factoryAbi, functionName: 'getPair', args: [usdc, token] });
  const [[r0, r1], token0, [fresh, fairOne]] = await Promise.all([
    publicClient.readContract({ address: pair, abi: pairAbi, functionName: 'getReserves' }),
    publicClient.readContract({ address: pair, abi: pairAbi, functionName: 'token0' }),
    publicClient.readContract({ address: CONTRACTS.oracle, abi: oracleAbi, functionName: 'quote', args: [token, usdc, 10n ** BigInt(dt)] }),
  ]);
  if (!fresh) return; // no trusted price to aim at
  const [ru, rt] = token0.toLowerCase() === usdc.toLowerCase() ? [r0, r1] : [r1, r0];
  const oracle = Number(fairOne) / 10 ** du; // USDC per token
  const U = Number(ru) / 10 ** du;
  const T = Number(rt) / 10 ** dt;
  const pool = U / T;
  const gap = pool / oracle - 1;
  if (Math.abs(gap) < THRESHOLD) return;

  // Constant product: the reserves at the oracle price are U' = sqrt(k * oracle) and T' = sqrt(k / oracle). The
  // extra 0.25% covers the pool's fee on the amount sold.
  const k = U * T;
  const sellToken = pool > oracle; // the token is dear in the pool: sell it for USDC
  let amount = (sellToken ? Math.sqrt(k / oracle) - T : Math.sqrt(k * oracle) - U) * 1.0025;
  const tokenIn = sellToken ? token : usdc;
  const decimalsIn = sellToken ? dt : du;

  // Get what is sold: mint test tokens, or wrap a capped amount of tBNB.
  const have = await publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] });
  if (symbol === 'BNB' && sellToken) {
    const bnb = Number(await publicClient.getBalance({ address: account.address })) / 1e18;
    amount = Math.min(amount, MAX_BNB, Math.max(0, bnb - BNB_FLOOR));
    if (amount <= 0) return log(`pools BNB: ${(gap * 100).toFixed(1)}% off the oracle, but the keeper's tBNB is low`);
  }
  const amountIn = units(amount, decimalsIn);
  if (have < amountIn) {
    const need = amountIn - have;
    if (symbol === 'BNB' && sellToken) await sendValue(tokenIn, need, 'routine', 'pools'); // WBNB wraps what it's sent
    else await send({ address: tokenIn, abi: erc20Abi, functionName: 'mint', args: [account.address, need] }, 'routine', 'pools');
  }
  const allowance = await publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'allowance', args: [account.address, router] });
  if (allowance < amountIn) await send({ address: tokenIn, abi: erc20Abi, functionName: 'approve', args: [router, maxUint256] }, 'routine', 'pools');

  const path = sellToken ? [token, usdc] : [usdc, token];
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  await send({ address: router, abi: routerAbi, functionName: 'swapExactTokensForTokens', args: [amountIn, 0n, path, account.address, deadline] }, 'routine', 'pools');
  log(`pools ${symbol}: was ${(gap * 100).toFixed(1)}% off the oracle, sold ${amount.toFixed(6)} ${sellToken ? symbol : 'USDC'}`);
}
