import { erc20Abi, keccak256, parseUnits, toHex, zeroHash, type Hex } from 'viem';

import type { ActionOptions, PlannedSignature, SignIntent } from '../api.ts';
import { describeTypedData } from '../confirm.ts';
import { MOCK_PRICES } from './mock-shared.ts';
import {
  computeQuote,
  ctfAbi,
  exchangeOf,
  LEGACY_SETS,
  legacyExchangeAbi,
  negRiskAdapterAbi,
  orderIntent,
  orderRow,
  orderRows,
  orderTitle,
  orderTypedData,
  positionRow,
  PREDICT_EXCHANGE,
  PREDICT_META,
  PREDICT_USDT,
  predictExchangeAbi,
  resolutionOf,
  SET_WORDS,
  type PredictActivity,
  type PredictBook,
  type PredictCategory,
  type PredictFunActions,
  type PredictMarket,
  type PredictOrder,
  type PredictOrderInput,
  type PredictPosition,
  type PredictTrade,
} from './predictfun.ts';
import { fmt, testTokenIntent } from './shared.ts';
import type { ActionResult, MockProtocolContext, ProtocolAdapter, ProtocolPosition, ProtocolState } from './types.ts';

/**
 * Demo Predict.fun: a handful of markets with plausible books, one negative-risk category (three linked markets), the
 * same sheets as live (login message, approvals, the EIP-712 order with readable rows, splits, merges, converts),
 * instant fills for orders that cross the book, and one short market that resolves a few minutes after the demo
 * starts so redeeming can be tried.
 */

const WEI = 10n ** 18n;
const tokenId = (s: string) => BigInt(keccak256(toHex(`snap-demo-predict:${s}`))).toString();
const conditionId = (s: string) => keccak256(toHex(`snap-demo-predict-condition:${s}`));
const FED_SLUG = 'demo-fed-chair';
const FED_ID = keccak256(toHex('snap-demo-predict-category:fed-chair'));

interface DemoMarket extends Omit<PredictMarket, 'outcomes'> {
  /** The first outcome's mid price. */
  mid: number;
  names: [string, string];
  /** ms since epoch: resolves then, to `resolvesTo`. */
  resolvesAt?: number;
  resolvesTo?: 1 | 2;
}

const started = Date.now();
const BTC_ABOVE = Math.round((MOCK_PRICES.BNB * 160) / 1000) * 1000;

type DemoSeed = Pick<DemoMarket, 'id' | 'title' | 'question' | 'mid' | 'names' | 'isNegRisk' | 'resolvesAt' | 'resolvesTo'> & { categorySlug?: string; questionIndex?: number };

const SEEDS: DemoSeed[] = [
  { id: 901, title: 'Fed cut', question: 'Will the Fed cut rates at its January meeting?', mid: 0.34, names: ['Yes', 'No'], isNegRisk: false },
  { id: 902, title: 'Kevin Hassett', question: 'Will Trump nominate Kevin Hassett as the next Fed chair?', mid: 0.58, names: ['Yes', 'No'], isNegRisk: true, categorySlug: FED_SLUG, questionIndex: 0 },
  { id: 903, title: 'BNB ATH', question: 'Will BNB hit a new all-time high by March 31?', mid: 0.22, names: ['Yes', 'No'], isNegRisk: false },
  { id: 904, title: 'Lakers vs Celtics', question: 'Lakers vs Celtics: who wins on Friday?', mid: 0.47, names: ['Lakers', 'Celtics'], isNegRisk: false },
  {
    id: 905,
    title: 'BTC 5 min',
    question: `Bitcoin above $${BTC_ABOVE.toLocaleString('en-US')} in a few minutes?`,
    mid: 0.61,
    names: ['Up', 'Down'],
    isNegRisk: false,
    resolvesAt: started + 4 * 60_000,
    resolvesTo: 1,
  },
  { id: 906, title: 'Kevin Warsh', question: 'Will Trump nominate Kevin Warsh as the next Fed chair?', mid: 0.3, names: ['Yes', 'No'], isNegRisk: true, categorySlug: FED_SLUG, questionIndex: 1 },
  { id: 907, title: 'Someone else', question: 'Will Trump nominate someone else as the next Fed chair?', mid: 0.12, names: ['Yes', 'No'], isNegRisk: true, categorySlug: FED_SLUG, questionIndex: 2 },
];

const DEMO: DemoMarket[] = SEEDS.map((m) => ({
  categorySlug: `demo-${m.id}`,
  protocol: 'LEGACY' as const,
  isYieldBearing: false,
  feeRateBps: 200,
  makerFeeBps: 0,
  feeExponent: 1,
  decimalPrecision: 2,
  tradingStatus: 'OPEN',
  status: 'REGISTERED',
  conditionId: conditionId(String(m.id)),
  volume24hUsd: Math.round(1000 + m.mid * 9000),
  volumeTotalUsd: Math.round(1000 + m.mid * 9000) * 14,
  liquidityUsd: Math.round(5000 + m.mid * 20000),
  questionIndex: null,
  ...m,
}));

const round = (p: number) => Math.round(p * 100) / 100;

function marketOf(d: DemoMarket, now = Date.now()): PredictMarket {
  const resolved = d.resolvesAt !== undefined && now >= d.resolvesAt;
  const [a, b] = d.names;
  const spread = 0.02;
  const { mid: _m, names: _n, resolvesAt: _r, resolvesTo: _t, ...rest } = d;
  return {
    ...rest,
    tradingStatus: resolved ? 'CLOSED' : 'OPEN',
    status: resolved ? 'RESOLVED' : 'REGISTERED',
    winner: resolved ? d.resolvesTo : undefined,
    payouts: resolved ? { 1: d.resolvesTo === 1 ? 1 : 0, 2: d.resolvesTo === 2 ? 1 : 0 } : {},
    resolvedAt: resolved ? new Date(d.resolvesAt!).toISOString() : null,
    outcomes: [
      { name: a, indexSet: 1, tokenId: tokenId(`${d.id}:1`), bestBid: resolved ? null : round(d.mid - spread), bestAsk: resolved ? null : round(d.mid + spread) },
      { name: b, indexSet: 2, tokenId: tokenId(`${d.id}:2`), bestBid: resolved ? null : round(1 - d.mid - spread), bestAsk: resolved ? null : round(1 - d.mid + spread) },
    ],
  };
}

/** A market as lists show it: with its category's title, end and tags. */
function listed(d: DemoMarket): PredictMarket {
  const c = categoryOf(d.categorySlug);
  return { ...marketOf(d), category: { title: c.title, endsAt: c.endsAt, variant: c.variant ?? null, tags: c.tags } };
}

function categoryOf(slug: string): PredictCategory {
  const ms = DEMO.filter((d) => d.categorySlug === slug).map((d) => marketOf(d));
  if (ms.length === 0) throw new Error('No such category');
  const fed = slug === FED_SLUG;
  return {
    id: fed ? 9000 : ms[0]!.id,
    slug,
    title: fed ? 'Who will Trump nominate as Fed chair?' : ms[0]!.question,
    protocol: 'LEGACY',
    isNegRisk: fed,
    isYieldBearing: false,
    negRiskOnChainId: fed ? FED_ID : null,
    status: ms.every((m) => m.status === 'RESOLVED') ? 'RESOLVED' : 'OPEN',
    tags: [fed || ms[0]!.id === 901 ? { id: '1', name: 'Politics', parentId: null } : ms[0]!.id === 904 ? { id: '4', name: 'Sports', parentId: null } : { id: '2', name: 'Crypto', parentId: null }],
    markets: ms,
    endsAt: ms[0]!.id === 905 ? new Date(started + 4 * 60_000).toISOString() : new Date(started + (fed ? 40 : 6) * 86_400_000).toISOString(),
    variant: ms[0]!.id === 905 ? 'CRYPTO_UP_DOWN' : 'DEFAULT',
  };
}

const TAGS = [
  { id: '2', name: 'Crypto', parentId: null },
  { id: '1', name: 'Politics', parentId: null },
  { id: '4', name: 'Sports', parentId: null },
];

/** A believable book around the mid: five levels a side, deeper further out. */
function bookOf(m: PredictMarket, outcome: number): PredictBook {
  const o = m.outcomes[outcome]!;
  const asks: [number, number][] = [];
  const bids: [number, number][] = [];
  if (o.bestAsk === null && o.bestBid === null) return { asks, bids, at: Date.now() };
  for (let i = 0; i < 5; i++) {
    const ask = round((o.bestAsk ?? 0.5) + i * 0.01);
    const bid = round((o.bestBid ?? 0.5) - i * 0.01);
    if (ask < 1) asks.push([ask, 40 + i * 120]);
    if (bid > 0) bids.push([bid, 35 + i * 110]);
  }
  return { asks, bids, at: Date.now() };
}

interface Memory {
  usdt: bigint;
  loggedIn: boolean;
  allowance: Record<string, bigint>;
  /** Operators approved for the shares. */
  operators: Record<string, boolean>;
  orders: (PredictOrder & { signed?: boolean })[];
  /** tokenId -> shares (wei) */
  shares: Record<string, bigint>;
  avg: Record<string, number>;
  activity: PredictActivity[];
  trades: PredictTrade[];
  excludedFrom: bigint;
  nonce: number;
  seq: number;
}

const LOGIN_STEP: PlannedSignature = { label: 'Log in to Predict.fun', kind: 'message', functionName: 'personal_sign', optional: true };
const LOGIN_MESSAGE = () => `Please sign this message to log in. By signing, you accept the Predict Terms of Service, which you can find here: https://docs.predict.fun/terms-of-service Timestamp: ${Date.now()}`;
const usd = (wei: bigint) => `${fmt(wei, 18, 2)} test USDT`;

export function createPredictFunMock(ctx: MockProtocolContext): ProtocolAdapter<PredictFunActions> {
  const mem = (sub: number) =>
    ctx.memory<Memory>(sub, () => ({ usdt: 0n, loggedIn: false, allowance: {}, operators: {}, orders: [], shares: {}, avg: {}, activity: [], trades: [], excludedFrom: 0n, nonce: 0, seq: 1 }));
  const find = (id: number) => {
    const d = DEMO.find((x) => x.id === id);
    if (!d) throw new Error('No such market');
    return marketOf(d);
  };
  const log = (sub: number, a: Omit<PredictActivity, 'at' | 'protocol'>, tx?: Hex) => mem(sub).activity.unshift({ ...a, at: Date.now(), tx, protocol: 'LEGACY' });
  const set = (m: { isNegRisk: boolean }) => (m.isNegRisk ? LEGACY_SETS.negRisk : LEGACY_SETS.standard);
  const steps = (...s: PlannedSignature[]) => s;

  function intent(sub: number, title: string, rows: { label: string; value: string }[], planned: PlannedSignature[]): SignIntent {
    return {
      title,
      rows: [...rows, { label: 'From', value: ctx.address(sub) }],
      private: ['That this account is yours: the relay funded it, and it minted its own test USDT'],
      public: ["The transaction, its amounts and the account's new balances, at its address", "Predict.fun lists it in the account's activity"],
      steps: planned,
    };
  }

  async function login(sub: number, opts?: ActionOptions): Promise<ActionResult> {
    await ctx.sleep(400, opts?.signal);
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? {
        title: 'Log in to Predict.fun',
        rows: [{ label: 'As', value: ctx.address(sub) }],
        private: ['Your main account and other accounts: this logs in one account only'],
        public: ['Predict.fun links its account to this account, and records that it accepted its terms'],
        feePayer: 'Nothing to pay: it is a signature, not a transaction',
        steps: [LOGIN_STEP],
      },
    };
    await ctx.signMessage(sub, LOGIN_MESSAGE(), o);
    mem(sub).loggedIn = true;
    return { hashes: [], detail: 'Logged in to Predict.fun' };
  }

  async function positions(sub: number): Promise<PredictPosition[]> {
    await ctx.sleep(250);
    const m = mem(sub);
    const out: PredictPosition[] = [];
    for (const d of DEMO) {
      const market = marketOf(d);
      market.outcomes.forEach((oc) => {
        const amount = m.shares[oc.tokenId] ?? 0n;
        if (amount <= 0n) return;
        const resolved = market.status === 'RESOLVED';
        const won = resolved ? market.winner === oc.indexSet : null;
        if (resolved && won === false) return; // lost positions are left out, as Predict's API does
        const price = resolved ? (won ? 1 : 0) : ((oc.bestBid ?? 0) + (oc.bestAsk ?? 0)) / 2;
        const value = (Number(amount) / 1e18) * price;
        const avg = m.avg[oc.tokenId] ?? price;
        out.push({
          marketId: market.id,
          question: market.question,
          outcome: oc.name,
          indexSet: oc.indexSet,
          tokenId: oc.tokenId,
          conditionId: market.conditionId,
          protocol: market.protocol,
          isNegRisk: market.isNegRisk,
          isYieldBearing: false,
          amount,
          valueUsd: Math.round(value * 100) / 100,
          averagePrice: avg,
          pnlUsd: Math.round((value - (Number(amount) / 1e18) * avg) * 100) / 100,
          resolved,
          won,
          payout: resolved ? (won ? 1 : 0) : null,
          categorySlug: market.categorySlug,
        });
      });
    }
    return out;
  }

  const addShares = (sub: number, id: string, amount: bigint, price: number) => {
    const mm = mem(sub);
    const before = mm.shares[id] ?? 0n;
    if (amount > 0n) mm.avg[id] = before > 0n ? ((mm.avg[id] ?? price) * Number(before) + price * Number(amount)) / Number(before + amount) : price;
    mm.shares[id] = before + amount;
  };

  async function redeemOne(sub: number, p: PredictPosition, o: ActionOptions): Promise<Hex> {
    const mm = mem(sub);
    const held = mm.shares[p.tokenId] ?? 0n;
    const s = set(p);
    const allow = p.isNegRisk && !mm.operators[s.adapter!] ? [{ address: s.ctf, abi: ctfAbi, functionName: 'setApprovalForAll', args: [s.adapter!, true] }] : [];
    const call = p.isNegRisk
      ? { address: s.adapter!, abi: negRiskAdapterAbi, functionName: 'redeemPositions', args: [p.conditionId, p.indexSet === 1 ? [held, 0n] : [0n, held]] }
      : { address: s.ctf, abi: ctfAbi, functionName: 'redeemPositions', args: [PREDICT_USDT.address, zeroHash, p.conditionId, [BigInt(p.indexSet)]] };
    // One transaction: the adapter's approval (when needed) and the redemption.
    const [r] = await ctx.send(sub, [...allow, call], o);
    if (allow.length) mm.operators[s.adapter!] = true;
    mm.shares[p.tokenId] = 0n;
    if (p.won) mm.usdt += held;
    log(sub, { kind: 'REDEEM', label: `Redeemed: ${fmt(held, 18, 2)} ${p.outcome}`, marketId: p.marketId, question: p.question, outcome: p.outcome, shares: Number(held) / 1e18 }, r!.hash);
    return r!.hash;
  }

  const redeemSteps = (p: PredictPosition) =>
    p.isNegRisk
      ? steps({ label: 'Allow the adapter to burn your shares', functionName: 'setApprovalForAll', contract: set(p).ctf, optional: true }, { label: 'Redeem', functionName: 'redeemPositions', contract: set(p).adapter })
      : steps({ label: 'Redeem', functionName: 'redeemPositions', contract: set(p).ctf });

  const actions: PredictFunActions = {
    async markets(o) {
      await ctx.sleep(500, o?.signal);
      const q = o?.search?.toLowerCase();
      const resolvedOnly = o?.status === 'RESOLVED';
      const list = DEMO.map((d) => listed(d))
        .filter((m) => (resolvedOnly ? m.status === 'RESOLVED' : o?.all || m.status !== 'RESOLVED'))
        .filter((m) => !q || m.question.toLowerCase().includes(q))
        .filter((m) => !o?.tagId || categoryOf(m.categorySlug).tags.some((t) => t.id === o.tagId))
        .filter((m) => !o?.variant || (o.variant === 'CRYPTO_UP_DOWN' && m.id === 905));
      if (o?.sort === 'VOLUME_24H_DESC' || o?.sort === 'VOLUME_TOTAL_DESC') list.sort((a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0));
      return { markets: list, searchFallback: q ? true : undefined };
    },
    async market(id, signal) {
      await ctx.sleep(200, signal);
      return find(id);
    },
    async categories(o) {
      await ctx.sleep(400, o?.signal);
      const slugs = [...new Set(DEMO.map((d) => d.categorySlug))];
      return { categories: slugs.map(categoryOf).filter((c) => (o?.status ?? 'OPEN') === c.status && (!o?.tagId || c.tags.some((t) => t.id === o.tagId))) };
    },
    async category(slug, signal) {
      await ctx.sleep(250, signal);
      return categoryOf(slug);
    },
    async tags(signal) {
      await ctx.sleep(150, signal);
      return TAGS;
    },
    async marketInfo(id, signal) {
      await ctx.sleep(350, signal);
      const m = find(id);
      const d = DEMO.find((x) => x.id === id)!;
      const logs = [{ status: 'REGISTERED', timestamp: new Date(started - 20 * 86_400_000).toISOString() }];
      if (m.status === 'RESOLVED') {
        logs.push({ status: 'PRICE_PROPOSED', timestamp: new Date(d.resolvesAt! - 30_000).toISOString(), proposedOutcomeLabel: m.outcomes[(d.resolvesTo ?? 1) - 1]!.name } as never);
        logs.push({ status: 'RESOLVED', timestamp: new Date(d.resolvesAt!).toISOString() });
      }
      return {
        market: m,
        stats: { volume24hUsd: m.volume24hUsd, volumeTotalUsd: (m.volume24hUsd ?? 0) * 14, liquidityUsd: m.liquidityUsd },
        lastSale: m.status === 'RESOLVED' ? null : { outcome: m.outcomes[0]!.name, price: round(d.mid), side: 'buy' },
        resolution: resolutionOf(m, logs),
        updates: id === 905 ? [{ content: 'Resolves from the Chainlink BTC/USD price at the end of the round.', at: new Date(started).toISOString() }] : [],
      };
    },
    async history(id, period = '30d', signal) {
      await ctx.sleep(300, signal);
      const d = DEMO.find((x) => x.id === id);
      if (!d) throw new Error('No such market');
      const span = { '1d': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000, all: 90 * 86_400_000 }[period];
      const count = period === '30d' ? 30 : 24;
      const now = Date.now();
      // A gentle walk that ends at today's mid.
      const points = Array.from({ length: count }, (_, i) => {
        const t = now - span + (span * i) / (count - 1);
        const wobble = Math.sin((i + id) * 1.3) * 0.04 + ((count - 1 - i) / count) * (0.5 - d.mid) * 0.3;
        return { t, chance: Math.min(0.99, Math.max(0.01, round(d.mid + wobble))) };
      });
      points[points.length - 1]!.chance = d.mid;
      return { period, points };
    },
    async orderbook(id, outcome, signal) {
      await ctx.sleep(200, signal);
      return bookOf(find(id), outcome);
    },
    async quote(input, signal) {
      await ctx.sleep(200, signal);
      const m = find(input.marketId);
      return computeQuote(m, input, input.type === 'market' ? bookOf(m, input.outcome) : undefined, exchangeOf(m));
    },
    async profile(sub, signal) {
      await ctx.sleep(200, signal);
      return mem(sub).loggedIn ? { name: `user-${parseInt(ctx.address(sub).slice(2, 7), 16) % 100_000}`, points: 0, rank: null } : null;
    },
    async trades(sub, signal) {
      await ctx.sleep(250, signal);
      return [...mem(sub).trades];
    },
    async activity(sub, signal) {
      await ctx.sleep(250, signal);
      const mm = mem(sub);
      // Logged out, Predict's public feed leaves order events out.
      return mm.activity.filter((a) => mm.loggedIn || !['CREATE', 'MATCH_SUCCESS', 'CANCEL'].includes(a.kind));
    },
    async pnl(sub, _period, signal) {
      await ctx.sleep(250, signal);
      const total = (await positions(sub)).reduce((s, p) => s + (p.pnlUsd ?? 0), 0);
      return mem(sub).trades.length ? [{ t: started, pnl: 0 }, { t: Date.now(), pnl: Math.round(total * 100) / 100 }] : [];
    },
    isLoggedIn: async (sub) => mem(sub).loggedIn,
    login,
    async logout(sub) {
      mem(sub).loggedIn = false;
    },
    async getTestUsdt(sub, amount, opts) {
      if (amount <= 0n || amount > parseUnits('10000', 18)) throw new Error('Pick between 1 and 10,000 test USDT');
      const me = ctx.address(sub);
      const it = testTokenIntent(PREDICT_USDT, amount, { address: me });
      it.title = `Get ${fmt(amount, 18)} test USDT from Predict.fun's faucet`;
      const [r] = await ctx.send(sub, [{ address: PREDICT_USDT.address, abi: PREDICT_META.contracts![0]!.abi!, functionName: 'allocateTo', args: [me, amount] }], { ...opts, intent: opts?.intent ?? it });
      mem(sub).usdt += amount;
      return { hashes: [r!.hash], detail: `Got ${fmt(amount, 18)} test USDT` };
    },
    async placeOrder(sub, input: PredictOrderInput, opts) {
      const me = ctx.address(sub);
      const m = find(input.marketId);
      if (m.tradingStatus !== 'OPEN') throw new Error('This market is not trading right now.');
      const book = bookOf(m, input.outcome);
      const q = computeQuote(m, input, input.type === 'market' ? book : undefined, exchangeOf(m));
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? orderIntent(q, { address: me }) };
      const mm = mem(sub);
      const hashes: Hex[] = [];
      if (!mm.loggedIn) await login(sub, o);
      if (q.side === 'buy') {
        if (mm.usdt < q.usdt) throw new Error(`This account has ${fmt(mm.usdt, 18, 2)} USDT of test USDT; the order needs ${fmt(q.usdt, 18, 2)} USDT. Get test USDT first.`);
        const reserved = mm.orders.filter((x) => x.side === 'buy').reduce((s, x) => s + BigInt(Math.round((x.shares - x.filled) * x.price * 1e6)) * 10n ** 12n, 0n);
        const target = q.usdt + reserved;
        if ((mm.allowance[q.exchange] ?? 0n) < target) {
          const [r] = await ctx.send(sub, [{ address: PREDICT_USDT.address, abi: erc20Abi, functionName: 'approve', args: [q.exchange, target] }], o);
          hashes.push(r!.hash);
          mm.allowance[q.exchange] = target;
        }
      } else {
        const held = mm.shares[q.outcome.tokenId] ?? 0n;
        if (held < q.makerAmount) throw new Error(`This account holds ${fmt(held, 18, 2)} ${q.outcome.name} shares`);
        const s = set(m);
        // The approval set as one transaction.
        const ops = (m.isNegRisk ? [q.exchange, s.adapter!] : [q.exchange]).filter((op) => !mm.operators[op]);
        if (ops.length) {
          const [r] = await ctx.send(sub, ops.map((op) => ({ address: s.ctf, abi: ctfAbi, functionName: 'setApprovalForAll', args: [op, true] })), o);
          hashes.push(r!.hash);
          for (const op of ops) mm.operators[op] = true;
        }
      }
      const def = orderTypedData(q, me, undefined, BigInt(mm.nonce));
      const raw = describeTypedData(def, me);
      await ctx.signTypedData(sub, def, o, {
        args: [...orderRows(q), ...(raw.args ?? []).map((a) => ({ name: `signed ${a.name}`, value: a.value }))],
        notes: ['Predict.fun matches the order off-chain; a match settles on-chain from this account.'],
      });
      await ctx.sleep(700, opts?.signal);
      const orderId = String(950_000 + mm.seq++);
      const orderHash = keccak256(toHex(`snap-demo-order:${orderId}:${me}`));
      const price = Number(q.pricePerShare) / 1e18;
      const crosses = input.type === 'market' || (q.side === 'buy' ? price >= (q.outcome.bestAsk ?? 2) : price <= (q.outcome.bestBid ?? -1));
      if (crosses && !input.postOnly) {
        // Taker fill: the legacy fee is taken in shares on a buy, in USDT on a sell.
        const feeShares = q.side === 'buy' ? (q.shares * BigInt(m.feeRateBps) * BigInt(Math.round(Math.min(price, 1 - price) * 1e6))) / (10_000n * BigInt(Math.max(1, Math.round(price * 1e6)))) : 0n;
        if (q.side === 'buy') {
          addShares(sub, q.outcome.tokenId, q.shares - feeShares, price);
          mm.usdt -= (q.pricePerShare * q.shares) / WEI;
        } else {
          mm.shares[q.outcome.tokenId] = (mm.shares[q.outcome.tokenId] ?? 0n) - q.makerAmount;
          mm.usdt += (q.pricePerShare * q.makerAmount) / WEI - q.maxFee;
        }
        const tx = keccak256(toHex(`snap-demo-fill:${orderId}`));
        mm.trades.unshift({ marketId: m.id, question: m.question, outcome: q.outcome.name, side: q.side, role: 'taker', shares: Number(q.side === 'buy' ? q.shares : q.makerAmount) / 1e18, price, fee: q.side === 'buy' ? { amount: Number(feeShares) / 1e18, in: 'shares' } : { amount: Number(q.maxFee) / 1e18, in: 'USDT' }, at: Date.now(), tx, protocol: 'LEGACY' });
        log(sub, { kind: 'MATCH_SUCCESS', label: `Filled (${q.side}): ${fmt(q.shares, 18, 2)} ${q.outcome.name} at ${(price * 100).toFixed(1)}¢`, marketId: m.id, question: m.question, outcome: q.outcome.name, shares: Number(q.shares) / 1e18, price }, tx);
        return { hashes, ids: [orderId], orderId, orderHash, detail: `${orderTitle(q)}: filled` };
      }
      if (crosses && input.postOnly) throw new Error('Predict.fun: a post-only order must not cross the book (it would take). Pick a price behind the best one.');
      mm.orders.push({ id: orderId, hash: orderHash, marketId: m.id, question: m.question, outcome: q.outcome.name, side: q.side, price, shares: Number(q.shares) / 1e18, filled: 0, status: 'OPEN', protocol: 'LEGACY', strategy: 'LIMIT', tokenId: q.outcome.tokenId, signed: true });
      log(sub, { kind: 'CREATE', label: `Order placed (${q.side}): ${fmt(q.shares, 18, 2)} ${q.outcome.name} at ${(price * 100).toFixed(1)}¢`, marketId: m.id, question: m.question, outcome: q.outcome.name, shares: Number(q.shares) / 1e18, price });
      return { hashes, ids: [orderId], orderId, orderHash, detail: `${orderTitle(q)}: order placed` };
    },
    async orders(sub, o) {
      await ctx.sleep(250, o?.signal);
      const mm = mem(sub);
      return mm.loggedIn ? mm.orders.map(({ signed: _s, ...x }) => ({ ...x })) : [];
    },
    async orderStatus(sub, order, signal) {
      await ctx.sleep(200, signal);
      const x = mem(sub).orders.find((y) => y.hash === order.hash);
      return x ? { ...x } : null;
    },
    cancelOrder: (sub, order, opts) => actions.cancelOrders(sub, [order], opts),
    async cancelOrders(sub, list, opts) {
      const mm = mem(sub);
      if (list.length === 0) throw new Error('No order to cancel');
      const one = list.length === 1;
      const o: ActionOptions = {
        ...opts,
        intent: opts?.intent ?? {
          title: one ? 'Cancel a Predict.fun order' : `Cancel ${list.length} Predict.fun orders`,
          rows: [{ label: one ? 'Order' : 'Orders', value: list.map((x) => x.id).join(', ') }, { label: 'From', value: ctx.address(sub) }],
          private: ['Your main account'],
          public: ['Predict.fun sees this account remove the order'],
          feePayer: 'Free: Predict.fun takes it off its book (its signature stays valid on-chain until it expires)',
          steps: [LOGIN_STEP, { label: 'Remove the order', kind: 'message', functionName: 'Remove order' }],
        },
      };
      // Nothing is signed: the sheet asks first, as live mode does.
      await ctx.confirm(sub, { kind: 'message', functionName: 'Remove order', message: `Remove ${one ? `order ${list[0]!.id}` : `orders ${list.map((x) => x.id).join(', ')}`} from Predict.fun's book`, notes: ["Nothing is signed: SNAP! asks Predict.fun's API, logged in as this account, to remove the order."] }, o);
      if (!mm.loggedIn) await login(sub, o);
      await ctx.sleep(500, o.signal);
      const before = mm.orders.length;
      const ids = new Set(list.map((x) => x.id));
      for (const x of mm.orders.filter((y) => ids.has(y.id))) log(sub, { kind: 'CANCEL', label: `Order removed: ${x.side} ${x.shares.toFixed(2)} ${x.outcome}`, marketId: x.marketId, question: x.question, outcome: x.outcome });
      mm.orders = mm.orders.filter((x) => !ids.has(x.id));
      const n = before - mm.orders.length;
      return { hashes: [], ids: list.map((x) => x.id), detail: one ? (n ? 'Order cancelled' : 'The order was already filled or cancelled') : `Cancelled ${n} of ${list.length} orders` };
    },
    async cancelOnChain(sub, hashes, opts) {
      const mm = mem(sub);
      const picked = hashes.map((h) => mm.orders.find((x) => x.hash === h));
      if (picked.some((x) => !x?.signed)) throw new Error("This device didn't keep the signature of that order: remove it through Predict.fun instead (free), or wait for it to expire.");
      const groups = new Map<string, PredictOrder[]>();
      for (const x of picked as PredictOrder[]) {
        const ex = exchangeOf(find(x.marketId));
        groups.set(ex, [...(groups.get(ex) ?? []), x]);
      }
      const o: ActionOptions = {
        ...opts,
        intent: opts?.intent ?? intent(sub, hashes.length === 1 ? 'Cancel a Predict.fun order on-chain' : `Cancel ${hashes.length} Predict.fun orders on-chain`, [{ label: 'Orders', value: hashes.map((h) => `${h.slice(0, 10)}…`).join(', ') }], [{ label: 'Cancel on-chain', functionName: 'cancelOrders', repeat: groups.size }]),
      };
      // Every exchange's cancel in one transaction.
      const sent = await ctx.send(sub, [...groups.keys()].map((ex) => ({ address: ex as Hex, abi: ex === PREDICT_EXCHANGE ? predictExchangeAbi : legacyExchangeAbi, functionName: 'cancelOrders', args: [[]] })), o);
      const out: Hex[] = [...new Set(sent.map((r) => r.hash))];
      const set = new Set(hashes);
      for (const x of mm.orders.filter((y) => set.has(y.hash))) log(sub, { kind: 'CANCEL_ONCHAIN', label: `Order cancelled on-chain: ${x.side} ${x.shares.toFixed(2)} ${x.outcome}`, marketId: x.marketId, question: x.question }, out[0]);
      mm.orders = mm.orders.filter((x) => !set.has(x.hash));
      return { hashes: out, detail: `Cancelled ${hashes.length === 1 ? 'the order' : `${hashes.length} orders`} on-chain` };
    },
    async signedOrders(sub) {
      return mem(sub).orders.filter((x) => x.signed).map((x) => x.hash);
    },
    async cancelAllLegacyOnChain(sub, opts) {
      const mm = mem(sub);
      const exchanges = [...new Set(mm.orders.map((x) => exchangeOf(find(x.marketId))))];
      if (exchanges.length === 0) throw new Error('This account has no legacy order to cancel');
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? intent(sub, 'Cancel every legacy order on-chain', [{ label: 'How', value: "Raises this account's nonce: every order it signed there before can never fill" }], [{ label: 'Raise the nonce', functionName: 'incrementNonce', repeat: exchanges.length }]) };
      const sent = await ctx.send(sub, exchanges.map((ex) => ({ address: ex, abi: legacyExchangeAbi, functionName: 'incrementNonce', args: [] })), o);
      const out: Hex[] = [...new Set(sent.map((r) => r.hash))];
      mm.nonce++;
      mm.orders = [];
      return { hashes: out, detail: `Every legacy order of this account is cancelled on-chain (${exchanges.length} exchange${exchanges.length > 1 ? 's' : ''})` };
    },
    positions,
    async redeem(sub, p, opts) {
      const mm = mem(sub);
      const held = mm.shares[p.tokenId] ?? 0n;
      if (!p.resolved) throw new Error('This market has not resolved yet');
      if (held === 0n) throw new Error('This account holds none of these shares');
      const title = `Redeem ${fmt(held, 18, 2)} ${p.outcome} shares`;
      const o: ActionOptions = {
        ...opts,
        intent: opts?.intent ?? {
          ...intent(sub, title, [
            { label: 'Market', value: p.question },
            { label: 'Outcome', value: `${p.outcome}${p.won ? ' (won)' : ''}` },
            { label: 'Shares', value: fmt(held, 18, 4) },
            { label: 'Pays', value: p.won === false ? 'nothing' : `${fmt(held, 18, 4)} test USDT, to this account` },
          ], redeemSteps(p)),
          private: ['That this account is yours'],
          public: ["The redemption and the payout, at this account's address"],
        },
      };
      const hash = await redeemOne(sub, p, o);
      return { hashes: [hash], detail: `Redeemed ${fmt(held, 18, 2)} ${p.outcome} shares` };
    },
    async redeemAll(sub, opts) {
      const list = (await positions(sub)).filter((p) => p.resolved && p.won);
      if (list.length === 0) throw new Error('Nothing to redeem: no resolved position here pays anything');
      if (list.length === 1) return actions.redeem(sub, list[0]!, opts);
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? intent(sub, `Redeem ${list.length} resolved positions`, list.map((p) => ({ label: `${p.outcome}: ${p.question}`, value: `${fmt(p.amount, 18, 2)} shares` })), list.flatMap(redeemSteps)) };
      const hashes: Hex[] = [];
      for (const p of list) hashes.push(await redeemOne(sub, p, o));
      return { hashes, detail: `Redeemed ${list.length} positions` };
    },
    async canSplit() {
      return true;
    },
    async split(sub, input, opts) {
      const m = find(input.marketId);
      const mm = mem(sub);
      const amount = input.amount;
      if (amount < 10n ** 16n) throw new Error('Split at least 0.01 test USDT');
      if (m.status === 'RESOLVED') throw new Error('This market has resolved: redeem instead');
      if (mm.usdt < amount) throw new Error(`This account has only ${usd(mm.usdt)}`);
      const [yes, no] = m.outcomes as [PredictMarket['outcomes'][number], PredictMarket['outcomes'][number]];
      const s = set(m);
      const spender = m.isNegRisk ? s.adapter! : s.ctf;
      const title = `Split ${fmt(amount, 18, 2)} test USDT into ${yes.name} and ${no.name}`;
      const o: ActionOptions = {
        ...opts,
        intent: opts?.intent ?? intent(sub, title, [{ label: 'Market', value: m.question }, { label: 'Pays', value: usd(amount) }, { label: 'Gets', value: `${fmt(amount, 18, 4)} ${yes.name} + ${fmt(amount, 18, 4)} ${no.name} shares` }], [{ label: 'Allow', functionName: 'approve', contract: PREDICT_USDT.address, optional: true }, { label: 'Split', functionName: 'splitPosition', contract: spender }]),
      };
      const allow = (mm.allowance[spender] ?? 0n) < amount ? [{ address: PREDICT_USDT.address, abi: erc20Abi, functionName: 'approve', args: [spender, amount] }] : [];
      const call = m.isNegRisk
        ? { address: spender, abi: negRiskAdapterAbi, functionName: 'splitPosition', args: [m.conditionId, amount] }
        : { address: spender, abi: ctfAbi, functionName: 'splitPosition', args: [PREDICT_USDT.address, zeroHash, m.conditionId, [1n, 2n], amount] };
      // One transaction: the approval (when short) and the split.
      const [r] = await ctx.send(sub, [...allow, call], o);
      if (allow.length) mm.allowance[spender] = amount;
      const hashes: Hex[] = [r!.hash];
      mm.allowance[spender] = (mm.allowance[spender] ?? 0n) - amount;
      mm.usdt -= amount;
      addShares(sub, yes.tokenId, amount, 0.5);
      addShares(sub, no.tokenId, amount, 0.5);
      log(sub, { kind: 'SPLIT', label: `Split test USDT into Yes and No: ${fmt(amount, 18, 2)}`, marketId: m.id, question: m.question, shares: Number(amount) / 1e18 }, r!.hash);
      return { hashes, detail: `Split ${fmt(amount, 18, 2)} test USDT into ${fmt(amount, 18, 2)} ${yes.name} and ${fmt(amount, 18, 2)} ${no.name}` };
    },
    async merge(sub, input, opts) {
      const m = find(input.marketId);
      const mm = mem(sub);
      const amount = input.amount;
      if (amount <= 0n) throw new Error('Enter a number of shares');
      const [yes, no] = m.outcomes as [PredictMarket['outcomes'][number], PredictMarket['outcomes'][number]];
      const y = mm.shares[yes.tokenId] ?? 0n;
      const nn = mm.shares[no.tokenId] ?? 0n;
      const most = y < nn ? y : nn;
      if (most < amount) throw new Error(`This account can merge at most ${fmt(most, 18, 2)}: it holds ${fmt(y, 18, 2)} ${yes.name} and ${fmt(nn, 18, 2)} ${no.name}`);
      const s = set(m);
      const title = `Merge ${fmt(amount, 18, 2)} ${yes.name} + ${no.name} into test USDT`;
      const planned = m.isNegRisk
        ? steps({ label: 'Allow the adapter to move your shares', functionName: 'setApprovalForAll', contract: s.ctf, optional: true }, { label: 'Merge', functionName: 'mergePositions', contract: s.adapter })
        : steps({ label: 'Merge', functionName: 'mergePositions', contract: s.ctf });
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? intent(sub, title, [{ label: 'Market', value: m.question }, { label: 'Gives', value: `${fmt(amount, 18, 4)} ${yes.name} + ${fmt(amount, 18, 4)} ${no.name} shares` }, { label: 'Gets', value: usd(amount) }], planned) };
      const allow = m.isNegRisk && !mm.operators[s.adapter!] ? [{ address: s.ctf, abi: ctfAbi, functionName: 'setApprovalForAll', args: [s.adapter!, true] }] : [];
      const call = m.isNegRisk
        ? { address: s.adapter!, abi: negRiskAdapterAbi, functionName: 'mergePositions', args: [m.conditionId, amount] }
        : { address: s.ctf, abi: ctfAbi, functionName: 'mergePositions', args: [PREDICT_USDT.address, zeroHash, m.conditionId, [1n, 2n], amount] };
      const [r] = await ctx.send(sub, [...allow, call], o);
      if (allow.length) mm.operators[s.adapter!] = true;
      const hashes: Hex[] = [r!.hash];
      mm.shares[yes.tokenId] = y - amount;
      mm.shares[no.tokenId] = nn - amount;
      mm.usdt += amount;
      log(sub, { kind: 'MERGE', label: `Merged Yes and No into test USDT: ${fmt(amount, 18, 2)}`, marketId: m.id, question: m.question, shares: Number(amount) / 1e18 }, r!.hash);
      return { hashes, detail: `Merged ${fmt(amount, 18, 2)} ${yes.name} + ${no.name} into ${fmt(amount, 18, 2)} test USDT` };
    },
    async convert(sub, input, opts) {
      const c = categoryOf(input.categorySlug);
      const mm = mem(sub);
      const amount = input.amount;
      if (!c.isNegRisk || !c.negRiskOnChainId) throw new Error('Only a negative-risk category (one winner among several markets) can convert');
      if (amount <= 0n) throw new Error('Enter a number of shares');
      const chosen = [...new Set(input.marketIds)].map((id) => c.markets.find((m) => m.id === id));
      if (chosen.length === 0 || chosen.some((m) => !m)) throw new Error('Pick markets of this category');
      const picked = chosen as PredictMarket[];
      for (const m of picked) {
        const held = mm.shares[m.outcomes[1]!.tokenId] ?? 0n;
        if (held < amount) throw new Error(`This account holds ${fmt(held, 18, 2)} No shares of "${m.title}"`);
      }
      const others = c.markets.filter((m) => !picked.includes(m));
      const s = LEGACY_SETS.negRisk;
      const usdtOut = amount * BigInt(picked.length - 1);
      const title = `Convert ${fmt(amount, 18, 2)} No of ${picked.length} market${picked.length > 1 ? 's' : ''}`;
      const o: ActionOptions = {
        ...opts,
        intent: opts?.intent ?? intent(sub, title, [
          { label: 'Category', value: c.title },
          { label: 'Gives', value: `${fmt(amount, 18, 4)} No shares of each of: ${picked.map((m) => m.title).join(', ')}` },
          { label: 'Gets', value: `${fmt(amount, 18, 4)} Yes shares of each of the ${others.length} other markets${usdtOut > 0n ? `, and ${usd(usdtOut)}` : ''}` },
          { label: 'Fee', value: 'None' },
        ], [{ label: 'Allow the adapter to move your shares', functionName: 'setApprovalForAll', contract: s.ctf, optional: true }, { label: 'Convert', functionName: 'convertPositions', contract: s.adapter }]),
      };
      const allow = !mm.operators[s.adapter!] ? [{ address: s.ctf, abi: ctfAbi, functionName: 'setApprovalForAll', args: [s.adapter!, true] }] : [];
      const indexSet = picked.reduce((x, m) => x | (1n << BigInt(m.questionIndex ?? 0)), 0n);
      const [r] = await ctx.send(sub, [...allow, { address: s.adapter!, abi: negRiskAdapterAbi, functionName: 'convertPositions', args: [c.negRiskOnChainId, indexSet, amount] }], o);
      if (allow.length) mm.operators[s.adapter!] = true;
      const hashes: Hex[] = [r!.hash];
      for (const m of picked) mm.shares[m.outcomes[1]!.tokenId] = (mm.shares[m.outcomes[1]!.tokenId] ?? 0n) - amount;
      for (const m of others) addShares(sub, m.outcomes[0]!.tokenId, amount, m.outcomes[0]!.bestAsk ?? 0.5);
      mm.usdt += usdtOut;
      log(sub, { kind: 'CONVERT', label: `Converted No shares: ${fmt(amount, 18, 2)} of ${picked.map((m) => m.title).join(', ')}`, shares: Number(amount) / 1e18 }, r!.hash);
      return { hashes, detail: `Converted ${fmt(amount, 18, 2)} No of ${picked.map((m) => `"${m.title}"`).join(', ')}` };
    },
    async setOperation(_sub, input) {
      // The demo's categories are all legacy, as on testnet today: the new protocol's set operations aren't shown.
      throw new Error(`${SET_WORDS[input.op] ?? 'Set operations'}: only on Predict.fun's new protocol; this demo category is legacy (convert instead)`);
    },
    async selfExclusion(sub) {
      const from = mem(sub).excludedFrom;
      return { active: from > 0n, pending: false, fromBlock: from };
    },
    async selfExclude(sub, opts) {
      const mm = mem(sub);
      if (mm.excludedFrom > 0n) throw new Error('This account is already self-excluded');
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? intent(sub, 'Stop this account trading on Predict.fun', [{ label: 'What', value: "A self-exclusion on Predict.fun's Exchange: none of this account's orders can fill there until you lift it" }, { label: 'Applies to', value: "Markets on Predict.fun's new protocol (legacy exchanges have no such switch)" }], [{ label: 'Self-exclude', functionName: 'selfExclude', contract: PREDICT_EXCHANGE }]) };
      const [r] = await ctx.send(sub, [{ address: PREDICT_EXCHANGE, abi: predictExchangeAbi, functionName: 'selfExclude', args: [] }], o);
      mm.excludedFrom = 1n;
      return { hashes: [r!.hash], detail: "Self-excluded: this account's orders on the new protocol can't fill" };
    },
    async cancelSelfExclusion(sub, opts) {
      const mm = mem(sub);
      if (mm.excludedFrom === 0n) throw new Error('This account is not self-excluded');
      const o: ActionOptions = { ...opts, intent: opts?.intent ?? intent(sub, 'Let this account trade on Predict.fun again', [{ label: 'What', value: "Lifts the self-exclusion on Predict.fun's Exchange" }], [{ label: 'Lift the self-exclusion', functionName: 'cancelSelfExclusion', contract: PREDICT_EXCHANGE }]) };
      const [r] = await ctx.send(sub, [{ address: PREDICT_EXCHANGE, abi: predictExchangeAbi, functionName: 'cancelSelfExclusion', args: [] }], o);
      mm.excludedFrom = 0n;
      return { hashes: [r!.hash], detail: 'Self-exclusion lifted' };
    },
  };

  async function state(sub: number): Promise<ProtocolState> {
    await ctx.sleep(300);
    const mm = mem(sub);
    const list: ProtocolPosition[] = [];
    const alerts: string[] = [];
    for (const p of await positions(sub)) {
      list.push(positionRow(p));
      if (p.resolved && p.won) alerts.push(`"${p.question}" resolved: redeem your shares`);
    }
    for (const o of mm.loggedIn ? mm.orders : []) list.push(orderRow(o));
    const gas = ctx.wallet.gas(sub);
    return {
      subWallet: sub,
      address: ctx.address(sub),
      balances: [
        { symbol: 'USDT', token: PREDICT_USDT.address, decimals: 18, amount: mm.usdt, usd: null, testOnly: true },
        { symbol: 'BNB', decimals: 18, amount: gas, usd: (Number(gas) / 1e18) * MOCK_PRICES.BNB },
      ],
      positions: list,
      alerts: alerts.length ? alerts : undefined,
      at: Date.now(),
    };
  }

  return { meta: PREDICT_META, state, actions };
}
