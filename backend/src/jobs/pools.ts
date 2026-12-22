// Keeps the PancakeSwap testnet pools behind the swap batchers near the oracle price. A batch trades only if the
// pool pays within the batcher's slippage allowance of the oracle (the sandwich guard), else it is cancelled and
// every deposit goes back. On testnet nobody else trades these pools, so as real prices move the pools drift
// past that allowance and every swap would cancel. Every few minutes this trades each pool back to the oracle:
// test USDC and the test stocks are minted (open mint); BNB is wrapped from the keeper's tBNB, a little at a time.
import { ASSETS, BATCHERS, CONTRACTS, type AssetSymbol } from '@snap/utils';
import { maxUint256, parseAbi, type Address } from 'viem';

import { account, publicClient } from '../config.ts';
import { RollingBudget } from '../guards.ts';
import { minOutAtOracle, planRepeg } from '../poolMath.ts';
import { log, neverSent, reason, send, sendValue } from '../tx.ts';

const EVERY_MS = Number(process.env.POOLS_EVERY_MS || 10 * 60_000);
/** Re-peg a pool once it is this far from the oracle (the batchers allow 3%). */
const THRESHOLD = Number(process.env.POOLS_THRESHOLD || 0.01);
/** At most this much tBNB is wrapped and sold per run, and never below the floor the faucet keeps. */
const MAX_BNB = Number(process.env.POOLS_MAX_BNB || 0.05);
const BNB_FLOOR = 0.35;
/**
 * At most this much tBNB is sold per rolling day. USDC mints freely, so anyone can buy the pool's WBNB with it
 * and leave the pool dear: each re-peg then refills the pool from the keeper's own tBNB. The cap bounds that.
 */
const bnbPerDay = new RollingBudget(24 * 3_600_000, Number(process.env.POOLS_MAX_BNB_PER_DAY || 0.2));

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
let running = false;
const routers = new Map<Address, Address>();

/**
 * Every pool behind a USDC batcher (BNB and each stock of utils/src/generated/stocks-97.json), one after another,
 * in the background: with a dozen pools a run takes minutes of waiting for receipts, and the main loop (prices
 * above all) must not wait for it. Its transactions go in the routine lane, behind price posts.
 */
export async function runPools() {
  if (process.env.POOLS === 'off' || running || Date.now() < nextAt) return;
  nextAt = Date.now() + EVERY_MS;
  running = true;
  void (async () => {
    for (const b of BATCHERS.filter((x) => x.from === 'USDC')) {
      try {
        await repeg(b.to, b.batcher);
      } catch (error) {
        log(`pools ${b.to}: ${reason(error)}`);
      }
    }
  })().finally(() => (running = false));
}

const units = (amount: number, decimals: number) => BigInt(Math.floor(amount * 10 ** Math.min(decimals, 12))) * 10n ** BigInt(Math.max(0, decimals - 12));

async function repeg(symbol: AssetSymbol, batcher: Address) {
  const usdc = ASSETS.USDC.underlying;
  const token = ASSETS[symbol].underlying;
  const du = ASSETS.USDC.underlyingDecimals;
  const dt = ASSETS[symbol].underlyingDecimals;

  let router = routers.get(batcher);
  if (!router) routers.set(batcher, (router = await publicClient.readContract({ address: batcher, abi: batcherAbi, functionName: 'router' })));
  const factory = await publicClient.readContract({ address: router, abi: routerAbi, functionName: 'factory' });
  const pair = await publicClient.readContract({ address: factory, abi: factoryAbi, functionName: 'getPair', args: [usdc, token] });
  if (BigInt(pair) === 0n) return; // no pool yet (a stock still being deployed)
  const [[r0, r1], token0, [fresh, fairOne]] = await Promise.all([
    publicClient.readContract({ address: pair, abi: pairAbi, functionName: 'getReserves' }),
    publicClient.readContract({ address: pair, abi: pairAbi, functionName: 'token0' }),
    publicClient.readContract({ address: CONTRACTS.oracle, abi: oracleAbi, functionName: 'quote', args: [token, usdc, 10n ** BigInt(dt)] }),
  ]);
  if (!fresh) return; // no trusted price to aim at
  const [ru, rt] = token0.toLowerCase() === usdc.toLowerCase() ? [r0, r1] : [r1, r0];
  const oracle = Number(fairOne) / 10 ** du; // USDC per token
  const plan = planRepeg(Number(ru) / 10 ** du, Number(rt) / 10 ** dt, oracle, THRESHOLD);
  if (!plan) return;
  const { gap, sellToken } = plan;
  let amount = plan.amountIn;
  const tokenIn = sellToken ? token : usdc;
  const decimalsIn = sellToken ? dt : du;
  const decimalsOut = sellToken ? du : dt;

  // Get what is sold: mint test tokens, or wrap a capped amount of tBNB.
  const have = await publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] });
  if (symbol === 'BNB' && sellToken) {
    const bnb = Number(await publicClient.getBalance({ address: account.address })) / 1e18;
    amount = Math.min(amount, MAX_BNB, Math.max(0, bnb - BNB_FLOOR), bnbPerDay.room());
    if (amount <= 0) return log(`pools BNB: ${(gap * 100).toFixed(1)}% off the oracle, but the keeper's tBNB is low or today's share is sold`);
  }
  const amountIn = units(amount, decimalsIn);
  if (have < amountIn) {
    const need = amountIn - have;
    if (symbol === 'BNB' && sellToken) {
      // WBNB wraps what it's sent. Counted once sent, even if the swap then fails (the tBNB is wrapped anyway),
      // or if its receipt is late (it may still land).
      await sendValue(tokenIn, need, 'routine', 'pools').then(
        () => bnbPerDay.spend(Number(need) / 1e18),
        (error: unknown) => {
          if (!neverSent(error)) bnbPerDay.spend(Number(need) / 1e18);
          throw error;
        },
      );
    } else await send({ address: tokenIn, abi: erc20Abi, functionName: 'mint', args: [account.address, need] }, 'routine', 'pools');
  }
  const allowance = await publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'allowance', args: [account.address, router] });
  if (allowance < amountIn) await send({ address: tokenIn, abi: erc20Abi, functionName: 'approve', args: [router, maxUint256] }, 'routine', 'pools');

  const path = sellToken ? [token, usdc] : [usdc, token];
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
  // Never below the oracle price (less the fee): see ORACLE_SLACK. The swap is simulated right before it is sent,
  // so a pool that moved meanwhile costs nothing; one moved by a sandwich in the mempool reverts.
  const minOut = units(minOutAtOracle(amount, sellToken, oracle), decimalsOut);
  await send({ address: router, abi: routerAbi, functionName: 'swapExactTokensForTokens', args: [amountIn, minOut, path, account.address, deadline] }, 'routine', 'pools');
  log(`pools ${symbol}: was ${(gap * 100).toFixed(1)}% off the oracle, sold ${amount.toFixed(6)} ${sellToken ? symbol : 'USDC'}`);
}
