import { decodeEventLog, erc20Abi, getAddress, isAddress, parseAbi, zeroAddress, type PublicClient } from 'viem';

import type { ActionOptions, Address, Hex, PlannedSignature, SignIntent } from '../api.ts';
import { pancakeRouterAbi } from './abis.ts';
import { ROUTER, quote as routerQuote, swapCall, swapSteps, type RouterQuote } from './pancake-router.ts';
import { SWAP_TOKENS } from './pancake-router.ts';
import { approveStep, ensureAllowance, fmt, minOut, plainError, readTokens } from './shared.ts';
import type { ActionResult, ProtocolAdapter, ProtocolContext, ProtocolPosition, ProtocolState, TokenAmount } from './types.ts';

/**
 * Flap (flap.sh), the meme-coin launchpad, on BNB testnet. Tokens trade on Flap's bonding curve through its Portal
 * until they graduate to PancakeSwap; the Portal's swapExactInput routes either way (curve or DEX), so one call buys
 * and sells any Flap token. A sub-wallet pays native BNB; when it has none to spare it swaps USDC to BNB on
 * PancakeSwap v2 first, in the same confirmation sheet.
 *
 * Verified on chain 97 (Dec 2026): the Portal proxy's implementation has quoteExactInput, swapExactInput and
 * getTokenV8Safe; buy, approve and sell simulate from a fresh address (about 320k, 50k and 340k gas). The testnet
 * Portal is the official one listed by Flap's own app config (portal 0x5bEa…10e9, chain 97).
 */

/** Flap's Portal on BNB testnet (proxy). */
export const FLAP_PORTAL: Address = getAddress('0x5bEacaF7ABCbB3aB280e80D007FD31fcE26510e9');
/** Flap's own backend for testnet (from its app config): token boards and details. Read through the routed fetch. */
export const FLAP_TESTNET_API = 'https://j38mmv936j.execute-api.eu-west-3.amazonaws.com/v1';
/** Native BNB as the Portal names it. */
const NATIVE: Address = zeroAddress;

/** The Portal functions SNAP! uses, checked against the testnet implementation's selectors. */
export const flapPortalAbi = parseAbi([
  'struct TokenStateV8Safe { uint8 status; uint256 reserve; uint256 circulatingSupply; uint256 price; uint8 tokenVersion; uint256 r; uint256 h; uint256 k; uint256 dexSupplyThresh; address quoteTokenAddress; bool nativeToQuoteSwapEnabled; bytes32 extensionID; uint256 buyTaxRate; uint256 sellTaxRate; address pool; uint256 progress; uint8 lpFeeProfile; uint8 dexId; }',
  'function getTokenV8Safe(address token) view returns (TokenStateV8Safe state)',
  'struct QuoteExactInputParams { address inputToken; address outputToken; uint256 inputAmount; }',
  'function quoteExactInput(QuoteExactInputParams params) returns (uint256 outputAmount)',
  'struct ExactInputParams { address inputToken; address outputToken; uint256 inputAmount; uint256 minOutputAmount; bytes permitData; }',
  'function swapExactInput(ExactInputParams params) payable returns (uint256 outputAmount)',
  'event TokenCreated(uint256 ts, address creator, uint256 nonce, address token, string name, string symbol, string meta)',
  'event TokenBought(uint256 ts, address token, address buyer, uint256 amount, uint256 eth, uint256 fee, uint256 postPrice)',
  'event TokenSold(uint256 ts, address token, address seller, uint256 amount, uint256 eth, uint256 fee, uint256 postPrice)',
]);

/** Every Flap token has 18 decimals and a 1 billion supply. */
export const FLAP_DECIMALS = 18;
const SUPPLY = 1_000_000_000n * 10n ** 18n;
/** BNB kept back for gas when buying with BNB: a buy, an approve and a sell at twice testnet's gas price, with room. */
export const GAS_RESERVE = 300_000_000_000_000n; // 0.0003 BNB
/** Default slippage: meme curves move fast (Flap's own app defaults to 15%). */
export const DEFAULT_SLIPPAGE_BPS = 500;
/** The most a USDC<->BNB leg may move the PancakeSwap pool (as the PancakeSwap adapter). */
const SWAP_MAX_IMPACT_BPS = 300;

/** Where a Flap token trades now. */
export type FlapStage = 'curve' | 'dex' | 'other';

export interface FlapToken {
  address: Address;
  name: string;
  symbol: string;
  stage: FlapStage;
  /** Last price, BNB (wei) per whole token, scaled 1e18. */
  price: bigint;
  /** BNB on the curve, in wei. */
  reserve: bigint;
  circulating: bigint;
  /** 0 to 1: how far along the curve to graduation. */
  progress: number;
  /** Market cap in BNB (wei): price times the 1 billion supply. 0 for graduated tokens (their price is on PancakeSwap). */
  marketCap: bigint;
  /** Market cap in USD from Flap's board, for graduated tokens (testnet BNB at Flap's own reference price). */
  marketCapUsd?: number;
  /** The token's own tax on buys and sells, in basis points (Flap's 1% fee is separate). */
  buyTaxBps: number;
  sellTaxBps: number;
  /** Paid in BNB (the testnet curves SNAP! can use); tokens quoted in another token are listed but not tradable here. */
  nativeQuote: boolean;
  /** Seconds since epoch when SNAP! last saw it trade or launch (on-chain events), if known. */
  lastActive?: number;
  creator?: Address;
}

export interface FlapQuote {
  side: 'buy' | 'sell';
  token: Address;
  /** BNB in (buy) or tokens in (sell), in wei. */
  amountIn: bigint;
  /** Tokens out (buy) or BNB out (sell), in wei, after Flap's fee and any token tax. */
  amountOut: bigint;
}

export interface FlapBuyParams {
  token: Address;
  /** Pay with native BNB, or with USDC swapped to BNB on PancakeSwap first. */
  pay: 'BNB' | 'USDC';
  /** In wei for BNB, 6-decimal units for USDC. */
  amount: bigint;
  /** Default 500 (5%). */
  slippageBps?: number;
}

export interface FlapSellParams {
  token: Address;
  /** Tokens to sell, in wei (18 decimals). */
  amount: bigint;
  /** Keep the BNB, or swap it to USDC on PancakeSwap after (USDC can go back through the relay). Default 'BNB'. */
  receive?: 'BNB' | 'USDC';
  slippageBps?: number;
}

export interface FlapActions {
  /** Tokens trading on Flap testnet: recent launches and trades (on-chain), plus Flap's trending board (graduated ones). */
  tokens(opts?: { signal?: AbortSignal; includeBoard?: boolean }): Promise<FlapToken[]>;
  /** One Flap token by address (a pasted contract), or an error when it isn't a Flap token. */
  token(address: string): Promise<FlapToken>;
  quoteBuy(token: Address, bnbIn: bigint): Promise<FlapQuote>;
  quoteSell(token: Address, amount: bigint): Promise<FlapQuote>;
  /** USDC to BNB on PancakeSwap v2 (6-decimal USDC in), for the panel's "pay with USDC" estimate. */
  quoteUsdcToBnb(usdcIn: bigint): Promise<bigint>;
  buy(subWallet: number, p: FlapBuyParams, opts?: ActionOptions): Promise<ActionResult & { tokensOut: bigint }>;
  sell(subWallet: number, p: FlapSellParams, opts?: ActionOptions): Promise<ActionResult & { bnbOut: bigint }>;
  /** Stop showing a token this sub-wallet no longer cares about (sold out, dust). */
  forget(subWallet: number, token: Address): Promise<void>;
}

// ------------------------------------------------------------------ pure helpers (shared with the demo)

export const stageOf = (status: number): FlapStage => (status === 1 ? 'curve' : status === 4 ? 'dex' : 'other');

/** BNB for `tokens` at `price` (both 18 decimals). */
export const valueAt = (tokens: bigint, price: bigint) => (tokens * price) / 10n ** 18n;

export const stageLabel = (s: FlapStage) => (s === 'curve' ? 'On the bonding curve' : s === 'dex' ? 'Graduated to PancakeSwap' : 'Not trading');

export function portalCall(inputToken: Address, outputToken: Address, amountIn: bigint, minOutput: bigint) {
  return {
    address: FLAP_PORTAL,
    abi: flapPortalAbi,
    functionName: 'swapExactInput',
    args: [{ inputToken, outputToken, inputAmount: amountIn, minOutputAmount: minOutput, permitData: '0x' as Hex }],
    value: inputToken === NATIVE ? amountIn : undefined,
  } as const;
}

const who = (address: Address) => ({ label: 'From', value: address });
const taxRow = (t: FlapToken, side: 'buy' | 'sell') => {
  const bps = side === 'buy' ? t.buyTaxBps : t.sellTaxBps;
  return { label: 'Fees', value: `Flap's 1% fee${bps > 0 ? ` and the token's ${bps / 100}% ${side} tax` : ''}, included in the estimate` };
};

const PRIVATE = ['That this sub-wallet is yours: the relay funded it with no on-chain link to you'];

export function buyIntent(t: FlapToken, p: FlapBuyParams, bnbIn: bigint, tokensOut: bigint, slippageBps: number, from: Address): SignIntent {
  const steps: PlannedSignature[] = [...(p.pay === 'USDC' ? swapSteps('USDC', 'BNB') : []), { label: `Buy ${t.symbol}`, functionName: 'swapExactInput', contract: FLAP_PORTAL }];
  return {
    title: `Buy ${t.symbol} on Flap`,
    rows: [
      { label: 'Token', value: `${t.name} (${t.symbol}) · ${t.address}` },
      ...(p.pay === 'USDC' ? [{ label: 'Pay', value: `${fmt(p.amount, 6, 2)} USDC, swapped to about ${fmt(bnbIn, 18, 6)} BNB on PancakeSwap` }] : [{ label: 'Pay', value: `${fmt(bnbIn, 18, 6)} BNB` }]),
      { label: 'Receive about', value: `${fmt(tokensOut, FLAP_DECIMALS, 2)} ${t.symbol}` },
      { label: 'At least', value: `${fmt(minOut(tokensOut, slippageBps), FLAP_DECIMALS, 2)} ${t.symbol} (${slippageBps / 100}% slippage)` },
      { label: 'Where', value: stageLabel(t.stage) },
      taxRow(t, 'buy'),
      who(from),
    ],
    private: PRIVATE,
    public: [`That this sub-wallet bought ${t.symbol} on Flap, the amount and the price`, ...(p.pay === 'USDC' ? ['Its USDC to BNB swap on PancakeSwap'] : []), "Flap's site and API list every trader of a token by address"],
    feePayer: 'Paid by the sub-wallet, in BNB',
    steps,
  };
}

export function sellIntent(t: FlapToken, p: FlapSellParams, bnbOut: bigint, slippageBps: number, from: Address, usdcOut?: bigint): SignIntent {
  const toUsdc = p.receive === 'USDC';
  return {
    title: `Sell ${fmt(p.amount, FLAP_DECIMALS, 2)} ${t.symbol} on Flap`,
    rows: [
      { label: 'Token', value: `${t.name} (${t.symbol}) · ${t.address}` },
      { label: 'Sell', value: `${fmt(p.amount, FLAP_DECIMALS, 2)} ${t.symbol}` },
      { label: 'Receive about', value: toUsdc && usdcOut !== undefined ? `${fmt(usdcOut, 6, 2)} USDC (${fmt(bnbOut, 18, 6)} BNB swapped on PancakeSwap)` : `${fmt(bnbOut, 18, 6)} BNB` },
      { label: 'At least', value: `${fmt(minOut(bnbOut, slippageBps), 18, 6)} BNB from Flap (${slippageBps / 100}% slippage)` },
      { label: 'Where', value: stageLabel(t.stage) },
      taxRow(t, 'sell'),
      who(from),
    ],
    private: PRIVATE,
    public: [`That this sub-wallet sold ${t.symbol} on Flap, the amount and the price`, ...(toUsdc ? ['Its BNB to USDC swap on PancakeSwap'] : [])],
    feePayer: 'Paid by the sub-wallet, in BNB',
    steps: [approveStep(t.address, `Allow Flap to take ${t.symbol}`), { label: `Sell ${t.symbol}`, functionName: 'swapExactInput', contract: FLAP_PORTAL }, ...(toUsdc ? swapSteps('BNB', 'USDC') : [])],
  };
}

// ------------------------------------------------------------------ the live adapter

type TokenState = {
  status: number;
  reserve: bigint;
  circulatingSupply: bigint;
  price: bigint;
  quoteTokenAddress: Address;
  buyTaxRate: bigint;
  sellTaxRate: bigint;
  progress: bigint;
};

const EVENT_TOPICS = ['TokenCreated', 'TokenBought', 'TokenSold'] as const;

export function createFlap(ctx: ProtocolContext): ProtocolAdapter<FlapActions> {
  const meta = {
    id: 'flap' as const,
    name: 'Flap',
    category: 'meme' as const,
    tab: 'Trade',
    network: 'BNB testnet' as const,
    summary: "Buy and sell meme coins on Flap's bonding curves from this sub-wallet",
    notes: [
      'Testnet meme coins: worthless, and only BNB comes back out (sell to USDC to return funds through the relay).',
      "Flap takes 1% of every trade; some tokens add their own tax. Curves move fast, so the default slippage is 5%.",
      'The token list comes from the last hour or so of on-chain activity and Flap\'s own board; paste any Flap token address to trade it.',
    ],
    contracts: [
      { address: FLAP_PORTAL, name: 'Flap Portal', abi: flapPortalAbi },
      { address: ROUTER, name: 'PancakeSwap v2 router', abi: pancakeRouterAbi },
    ],
  };

  const names = new Map<Address, { name: string; symbol: string }>();

  async function readState(client: PublicClient, token: Address): Promise<TokenState> {
    return (await client.readContract({ address: FLAP_PORTAL, abi: flapPortalAbi, functionName: 'getTokenV8Safe', args: [token] })) as TokenState;
  }

  async function nameOf(client: PublicClient, token: Address) {
    const known = names.get(token);
    if (known) return known;
    const [name, symbol] = await Promise.all([
      client.readContract({ address: token, abi: erc20Abi, functionName: 'name' }).catch(() => 'Unknown'),
      client.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }).catch(() => '???'),
    ]);
    const out = { name, symbol };
    names.set(token, out);
    return out;
  }

  function toToken(address: Address, s: TokenState, n: { name: string; symbol: string }, extra: Partial<FlapToken> = {}): FlapToken {
    return {
      address,
      name: n.name,
      symbol: n.symbol,
      stage: stageOf(Number(s.status)),
      price: s.price,
      reserve: s.reserve,
      circulating: s.circulatingSupply,
      progress: Math.min(1, Number(s.progress) / 1e18),
      marketCap: valueAt(SUPPLY, s.price),
      buyTaxBps: Number(s.buyTaxRate),
      sellTaxBps: Number(s.sellTaxRate),
      nativeQuote: s.quoteTokenAddress === zeroAddress,
      ...extra,
    };
  }

  /** One token, on `client` (the unbatched one when a sub-wallet's action follows). */
  async function load(client: PublicClient, token: Address): Promise<FlapToken> {
    const [s, n] = await Promise.all([readState(client, token).catch(() => undefined), nameOf(client, token)]);
    if (!s || Number(s.status) === 0) throw new Error('That address is not a Flap token');
    return toToken(token, s, n);
  }

  /** Recent Portal events, market-wide (no user address): what launched and traded in the last ~10,000 blocks. */
  async function recentActivity(): Promise<Map<Address, { ts: number; creator?: Address; name?: string; symbol?: string }>> {
    const out = new Map<Address, { ts: number; creator?: Address; name?: string; symbol?: string }>();
    const head = await ctx.sharedClient.getBlockNumber();
    // Public RPCs cap a log query at 5,000 blocks and keep only recent history: two windows, the older one optional.
    for (const back of [0n, 5000n]) {
      const toBlock = head - back;
      let logs;
      try {
        logs = await ctx.sharedClient.getLogs({ address: FLAP_PORTAL, events: flapPortalAbi.filter((x) => x.type === 'event' && (EVENT_TOPICS as readonly string[]).includes(x.name)) as never, fromBlock: toBlock - 4999n, toBlock });
      } catch {
        break;
      }
      for (const l of logs as { data: Hex; topics: [Hex, ...Hex[]] }[]) {
        try {
          const d = decodeEventLog({ abi: flapPortalAbi, data: l.data, topics: l.topics });
          if (d.eventName !== 'TokenCreated' && d.eventName !== 'TokenBought' && d.eventName !== 'TokenSold') continue;
          const a = d.args as { token: Address; ts: bigint; creator?: Address; name?: string; symbol?: string };
          const token = getAddress(a.token);
          const prev = out.get(token);
          const ts = Number(a.ts);
          out.set(token, { ...prev, ts: Math.max(prev?.ts ?? 0, ts), ...(d.eventName === 'TokenCreated' ? { creator: a.creator, name: a.name, symbol: a.symbol } : {}) });
          if (a.name && a.symbol) names.set(token, { name: a.name, symbol: a.symbol });
        } catch {}
      }
    }
    return out;
  }

  /** Flap's trending board for testnet (mostly graduated tokens), through the routed fetch. Empty when it's down. */
  async function board(signal?: AbortSignal): Promise<Map<Address, number | undefined>> {
    try {
      const b = await ctx.json<{ items?: { coin?: { address?: string; name?: string; symbol?: string }; marketCap?: string }[] }>(`${FLAP_TESTNET_API}/v3/board`, { signal, timeoutMs: 45_000 });
      return new Map(
        (b.items ?? []).flatMap((i) => {
          const a = i.coin?.address;
          if (!a || !isAddress(a, { strict: false })) return [];
          const token = getAddress(a.toLowerCase());
          if (i.coin?.name && i.coin.symbol) names.set(token, { name: i.coin.name, symbol: i.coin.symbol });
          const cap = Number(i.marketCap);
          return [[token, Number.isFinite(cap) ? cap : undefined] as const];
        }),
      );
    } catch {
      return new Map();
    }
  }

  /** The tokens this sub-wallet has touched, kept locally so they show up after the hour of event history passes. */
  const heldKey = (i: number) => String(i);
  async function remember(i: number, token: Address) {
    await ctx.store.update<Record<string, Address[]>>('held', {}, (m) => ({ ...m, [heldKey(i)]: [...new Set([...(m[heldKey(i)] ?? []), token])] }));
  }
  async function held(i: number): Promise<Address[]> {
    return (await ctx.store.load<Record<string, Address[]>>('held', {}))[heldKey(i)] ?? [];
  }

  async function quoteOn(client: PublicClient, input: Address, output: Address, amount: bigint): Promise<bigint> {
    if (amount <= 0n) throw new Error('Enter an amount above zero');
    try {
      const { result } = await client.simulateContract({ address: FLAP_PORTAL, abi: flapPortalAbi, functionName: 'quoteExactInput', args: [{ inputToken: input, outputToken: output, inputAmount: amount }] });
      return result;
    } catch (e) {
      throw new Error(`Flap can't quote this: ${plainError(e)}`);
    }
  }

  /** The USDC/WBNB pool is shallow and shared with the private-swap batches: refuse a leg that moves it 3% or more. */
  function impactGuard(q: RouterQuote) {
    if (q.impactBps >= SWAP_MAX_IMPACT_BPS) throw new Error(`The USDC/BNB swap would move PancakeSwap's shallow testnet pool by ${(q.impactBps / 100).toFixed(1)}%. Use a smaller amount.`);
  }

  function tradable(t: FlapToken) {
    if (t.stage === 'other') throw new Error(`${t.symbol} isn't trading on Flap right now`);
    if (!t.nativeQuote) throw new Error(`${t.symbol} trades against another token, not BNB; SNAP! only trades BNB pairs on Flap`);
  }

  const actions: FlapActions = {
    async tokens(opts) {
      const [activity, fromBoard] = await Promise.all([recentActivity(), opts?.includeBoard === false ? Promise.resolve(new Map<Address, number | undefined>()) : board(opts?.signal)]);
      const all = [...new Set([...activity.keys(), ...fromBoard.keys()])];
      const list = await Promise.all(
        all.map(async (address) => {
          try {
            const [s, n] = await Promise.all([readState(ctx.sharedClient, address), nameOf(ctx.sharedClient, address)]);
            const a = activity.get(address);
            return toToken(address, s, n, { lastActive: a?.ts, creator: a?.creator ? getAddress(a.creator) : undefined, marketCapUsd: fromBoard.get(address) });
          } catch {
            return undefined;
          }
        }),
      );
      const ok = list.filter((t): t is FlapToken => !!t && t.stage !== 'other' && t.nativeQuote);
      // Curve tokens first (most recently active first), then graduated ones by market cap.
      return ok.sort((a, b) => (a.stage !== b.stage ? (a.stage === 'curve' ? -1 : 1) : a.stage === 'curve' ? (b.lastActive ?? 0) - (a.lastActive ?? 0) : (b.marketCapUsd ?? 0) - (a.marketCapUsd ?? 0)));
    },

    async token(address) {
      if (!isAddress(address.trim(), { strict: false })) throw new Error('Enter a token contract address (0x…)');
      return load(ctx.client, getAddress(address.trim().toLowerCase()));
    },

    async quoteBuy(token, bnbIn) {
      return { side: 'buy', token, amountIn: bnbIn, amountOut: await quoteOn(ctx.client, NATIVE, token, bnbIn) };
    },

    async quoteSell(token, amount) {
      return { side: 'sell', token, amountIn: amount, amountOut: await quoteOn(ctx.client, token, NATIVE, amount) };
    },

    async quoteUsdcToBnb(usdcIn) {
      return (await routerQuote(ctx.client, 'USDC', 'BNB', usdcIn)).amountOut;
    },

    async buy(i, p, opts) {
      const slippage = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
      const me = ctx.address(i);
      const t = await load(ctx.client, p.token);
      tradable(t);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');

      let bnbIn: bigint;
      let swap: RouterQuote | undefined;
      if (p.pay === 'USDC') {
        const usdc = await ctx.client.readContract({ address: SWAP_TOKENS.USDC.address!, abi: erc20Abi, functionName: 'balanceOf', args: [me] });
        if (usdc < p.amount) throw new Error(`This sub-wallet has ${fmt(usdc, 6, 2)} USDC`);
        swap = await routerQuote(ctx.client, 'USDC', 'BNB', p.amount);
        impactGuard(swap);
        // Buy with what the swap is sure to give; anything above it stays as gas.
        bnbIn = minOut(swap.amountOut, 100);
      } else {
        const bal = await ctx.client.getBalance({ address: me });
        if (bal < p.amount + GAS_RESERVE) throw new Error(`Not enough BNB: this sub-wallet has ${fmt(bal, 18, 6)} BNB and keeps ${fmt(GAS_RESERVE, 18, 4)} for gas. Pay with USDC instead.`);
        bnbIn = p.amount;
      }
      const out = await quoteOn(ctx.client, NATIVE, t.address, bnbIn);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? buyIntent(t, p, bnbIn, out, slippage, me) };

      const hashes: Hex[] = [];
      if (swap) {
        const { call, approve } = swapCall('USDC', 'BNB', p.amount, minOut(swap.amountOut, 100), me);
        const h = await ensureAllowance(ctx, i, approve!, ROUTER, p.amount, o);
        if (h) hashes.push(h);
        hashes.push((await ctx.send(i, call, o)).hash);
        // Re-quote: the swap moved nothing on Flap, but time passed.
      }
      const fresh = swap ? await quoteOn(ctx.client, NATIVE, t.address, bnbIn) : out;
      const before = await ctx.client.readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [me] });
      hashes.push((await ctx.send(i, portalCall(NATIVE, t.address, bnbIn, minOut(fresh, slippage)), o)).hash);
      await remember(i, t.address);
      const after = await ctx.client.readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [me] });
      const got = after - before;
      return { hashes, tokensOut: got, detail: `Bought ${fmt(got, FLAP_DECIMALS, 2)} ${t.symbol} for ${fmt(bnbIn, 18, 6)} BNB${swap ? ` (from ${fmt(p.amount, 6, 2)} USDC)` : ''}` };
    },

    async sell(i, p, opts) {
      const slippage = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
      const me = ctx.address(i);
      const t = await load(ctx.client, p.token);
      tradable(t);
      if (p.amount <= 0n) throw new Error('Enter an amount above zero');
      const bal = await ctx.client.readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [me] });
      if (bal < p.amount) throw new Error(`This sub-wallet has ${fmt(bal, FLAP_DECIMALS, 2)} ${t.symbol}`);
      const bnbOut = await quoteOn(ctx.client, t.address, NATIVE, p.amount);
      const back = p.receive === 'USDC' ? await routerQuote(ctx.client, 'BNB', 'USDC', bnbOut) : undefined;
      if (back) impactGuard(back);
      const usdcOut = back?.amountOut;
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? sellIntent(t, p, bnbOut, slippage, me, usdcOut) };

      const hashes: Hex[] = [];
      const h = await ensureAllowance(ctx, i, t.address, FLAP_PORTAL, p.amount, o);
      if (h) hashes.push(h);
      const before = await ctx.client.getBalance({ address: me });
      const sellTx = await ctx.send(i, portalCall(t.address, NATIVE, p.amount, minOut(bnbOut, slippage)), o);
      hashes.push(sellTx.hash);
      // What the sell paid, from its receipt (the balance moved by the payout minus this transaction's gas).
      const receipt = await ctx.client.getTransactionReceipt({ hash: sellTx.hash });
      const after = await ctx.client.getBalance({ address: me });
      const got = after - before + receipt.gasUsed * receipt.effectiveGasPrice;
      let detail = `Sold ${fmt(p.amount, FLAP_DECIMALS, 2)} ${t.symbol} for ${fmt(got, 18, 6)} BNB`;
      if (p.receive === 'USDC') {
        const q = await routerQuote(ctx.client, 'BNB', 'USDC', got);
        const { call } = swapCall('BNB', 'USDC', got, minOut(q.amountOut, 100), me);
        hashes.push((await ctx.send(i, call, o)).hash);
        detail += `, swapped to about ${fmt(q.amountOut, 6, 2)} USDC`;
      }
      return { hashes, bnbOut: got, detail };
    },

    async forget(i, token) {
      await ctx.store.update<Record<string, Address[]>>('held', {}, (m) => ({ ...m, [heldKey(i)]: (m[heldKey(i)] ?? []).filter((a) => a !== token) }));
    },
  };

  return {
    meta,
    async state(i): Promise<ProtocolState> {
      const me = ctx.address(i);
      const [base, mine] = await Promise.all([readTokens(ctx, i, [SWAP_TOKENS.USDC, SWAP_TOKENS.BNB]), held(i)]);
      const positions: ProtocolPosition[] = [];
      const extra: TokenAmount[] = [];
      // One unbatched read per token: these name the sub-wallet.
      for (const token of mine) {
        try {
          const [bal, t] = await Promise.all([ctx.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [me] }), load(ctx.client, token)]);
          if (bal === 0n) continue;
          extra.push({ symbol: t.symbol, token, decimals: FLAP_DECIMALS, amount: bal, usd: null, testOnly: true });
          let worth: bigint | undefined;
          try {
            worth = t.stage === 'other' ? undefined : await quoteOn(ctx.client, token, NATIVE, bal);
          } catch {}
          positions.push({
            id: token,
            label: `${t.symbol} · ${t.name}`,
            kind: 'other',
            rows: [
              { label: 'Holding', value: `${fmt(bal, FLAP_DECIMALS, 2)} ${t.symbol}` },
              { label: 'Sells for about', value: worth !== undefined ? `${fmt(worth, 18, 6)} BNB` : 'No quote' },
              { label: 'Where', value: stageLabel(t.stage) },
              ...(t.stage === 'curve' ? [{ label: 'Curve progress', value: `${(t.progress * 100).toFixed(2)}%` }] : []),
            ],
            valueUsd: null,
            note: 'A testnet meme coin: worthless outside testnet. Sell it for BNB or USDC to move funds back.',
          });
        } catch {}
      }
      const bnb = base.find((b) => b.symbol === 'BNB')?.amount ?? 0n;
      const alerts = bnb < GAS_RESERVE / 3n ? ['Low on BNB for gas: buy with USDC, which swaps some to BNB first, or fund the sub-wallet again.'] : undefined;
      return { subWallet: i, address: me, balances: [...base, ...extra], positions, alerts, at: Date.now() };
    },
    actions,
  };
}
