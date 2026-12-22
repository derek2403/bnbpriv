import { erc20Abi, keccak256, parseUnits, toHex, zeroHash, type Hex } from 'viem';

import type { ActionOptions } from '../api.ts';
import { describeTypedData } from '../confirm.ts';
import { MOCK_PRICES } from './mock-shared.ts';
import {
  computeQuote,
  ctfAbi,
  exchangeOf,
  negRiskAdapterAbi,
  orderIntent,
  orderRows,
  orderTitle,
  orderTypedData,
  PREDICT_META,
  PREDICT_USDT,
  type PredictBook,
  type PredictFunActions,
  type PredictMarket,
  type PredictOrder,
  type PredictOrderInput,
  type PredictPosition,
} from './predictfun.ts';
import { fmt, testTokenIntent } from './shared.ts';
import type { ActionResult, MockProtocolContext, ProtocolAdapter, ProtocolPosition, ProtocolState } from './types.ts';

/**
 * Demo Predict.fun: a handful of markets with plausible books, the same sheets as live (login message, approvals,
 * the EIP-712 order with readable rows), instant fills for orders that cross the book, and one short market that
 * resolves a few minutes after the demo starts so redeeming can be tried.
 */

const WEI = 10n ** 18n;
const tokenId = (s: string) => BigInt(keccak256(toHex(`snap-demo-predict:${s}`))).toString();
const conditionId = (s: string) => keccak256(toHex(`snap-demo-predict-condition:${s}`));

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

type DemoSeed = Pick<DemoMarket, 'id' | 'title' | 'question' | 'mid' | 'names' | 'isNegRisk' | 'resolvesAt' | 'resolvesTo'>;

const SEEDS: DemoSeed[] = [
  { id: 901, title: 'Fed cut', question: 'Will the Fed cut rates at its January meeting?', mid: 0.34, names: ['Yes', 'No'], isNegRisk: false },
  { id: 902, title: 'Kevin Hassett', question: 'Will Trump nominate Kevin Hassett as the next Fed chair?', mid: 0.58, names: ['Yes', 'No'], isNegRisk: true },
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
  liquidityUsd: Math.round(5000 + m.mid * 20000),
  ...m,
}));

const round = (p: number) => Math.round(p * 100) / 100;

function marketOf(d: DemoMarket, now = Date.now()): PredictMarket {
  const resolved = d.resolvesAt !== undefined && now >= d.resolvesAt;
  const [a, b] = d.names;
  const spread = 0.02;
  return {
    ...d,
    tradingStatus: resolved ? 'CLOSED' : 'OPEN',
    status: resolved ? 'RESOLVED' : 'REGISTERED',
    winner: resolved ? d.resolvesTo : undefined,
    outcomes: [
      { name: a, indexSet: 1, tokenId: tokenId(`${d.id}:1`), bestBid: round(d.mid - spread), bestAsk: round(d.mid + spread) },
      { name: b, indexSet: 2, tokenId: tokenId(`${d.id}:2`), bestBid: round(1 - d.mid - spread), bestAsk: round(1 - d.mid + spread) },
    ],
  };
}

/** A believable book around the mid: five levels a side, deeper further out. */
function bookOf(m: PredictMarket, outcome: number): PredictBook {
  const o = m.outcomes[outcome]!;
  const asks: [number, number][] = [];
  const bids: [number, number][] = [];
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
  sharesApproved: boolean;
  orders: PredictOrder[];
  /** tokenId -> shares (wei) */
  shares: Record<string, bigint>;
  avg: Record<string, number>;
  seq: number;
}

const LOGIN_MESSAGE = () => `Please sign this message to log in. By signing, you accept the Predict Terms of Service, which you can find here: https://docs.predict.fun/terms-of-service Timestamp: ${Date.now()}`;

export function createPredictFunMock(ctx: MockProtocolContext): ProtocolAdapter<PredictFunActions> {
  const mem = (sub: number) => ctx.memory<Memory>(sub, () => ({ usdt: 0n, loggedIn: false, allowance: {}, sharesApproved: false, orders: [], shares: {}, avg: {}, seq: 1 }));
  const find = (id: number) => {
    const d = DEMO.find((x) => x.id === id);
    if (!d) throw new Error('No such market');
    return marketOf(d);
  };

  async function login(sub: number, opts?: ActionOptions): Promise<ActionResult> {
    await ctx.sleep(400, opts?.signal);
    const o: ActionOptions = {
      ...opts,
      intent: opts?.intent ?? {
        title: 'Log in to Predict.fun',
        rows: [{ label: 'As', value: ctx.address(sub) }],
        private: ['Your main account and other sub-wallets: this logs in one sub-wallet only'],
        public: ['Predict.fun links its account to this sub-wallet, and records that it accepted its terms'],
        feePayer: 'Nothing to pay: it is a signature, not a transaction',
        steps: [{ label: 'Log in to Predict.fun', kind: 'message', functionName: 'personal_sign', optional: true }],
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
        });
      });
    }
    return out;
  }

  const actions: PredictFunActions = {
    async markets(o) {
      await ctx.sleep(500, o?.signal);
      const q = o?.search?.toLowerCase();
      return { markets: DEMO.map((d) => marketOf(d)).filter((m) => (o?.all || m.status !== 'RESOLVED') && (!q || m.question.toLowerCase().includes(q))) };
    },
    async market(id, signal) {
      await ctx.sleep(200, signal);
      return find(id);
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
    isLoggedIn: async (sub) => mem(sub).loggedIn,
    login,
    async logout(sub) {
      mem(sub).loggedIn = false;
    },
    async getTestUsdt(sub, amount, opts) {
      if (amount <= 0n || amount > parseUnits('10000', 18)) throw new Error('Pick between 1 and 10,000 test USDT');
      const me = ctx.address(sub);
      const intent = testTokenIntent(PREDICT_USDT, amount, { address: me });
      intent.title = `Get ${fmt(amount, 18)} test USDT from Predict.fun's faucet`;
      const [r] = await ctx.send(sub, [{ address: PREDICT_USDT.address, abi: PREDICT_META.contracts![0]!.abi!, functionName: 'allocateTo', args: [me, amount] }], { ...opts, intent: opts?.intent ?? intent });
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
        if (mm.usdt < q.usdt) throw new Error(`This sub-wallet has ${fmt(mm.usdt, 18, 2)} USDT of test USDT; the order needs ${fmt(q.usdt, 18, 2)} USDT. Get test USDT first.`);
        const reserved = mm.orders.filter((x) => x.side === 'buy').reduce((s, x) => s + BigInt(Math.round((x.shares - x.filled) * x.price * 1e6)) * 10n ** 12n, 0n);
        const target = q.usdt + reserved;
        if ((mm.allowance[q.exchange] ?? 0n) < target) {
          const [r] = await ctx.send(sub, [{ address: PREDICT_USDT.address, abi: erc20Abi, functionName: 'approve', args: [q.exchange, target] }], o);
          hashes.push(r!.hash);
          mm.allowance[q.exchange] = target;
        }
      } else {
        const held = mm.shares[q.outcome.tokenId] ?? 0n;
        if (held < q.makerAmount) throw new Error(`This sub-wallet holds ${fmt(held, 18, 2)} ${q.outcome.name} shares`);
        if (!mm.sharesApproved) {
          const ctf = '0x2827AAef52D71910E8FBad2FfeBC1B6C2DA37743' as const;
          const operators = m.isNegRisk ? [q.exchange, '0x285c1B939380B130D7EBd09467b93faD4BA623Ed' as const] : [q.exchange];
          for (const op of operators) {
            const [r] = await ctx.send(sub, [{ address: ctf, abi: ctfAbi, functionName: 'setApprovalForAll', args: [op, true] }], o);
            hashes.push(r!.hash);
          }
          mm.sharesApproved = true;
        }
      }
      const def = orderTypedData(q, me);
      const raw = describeTypedData(def, me);
      await ctx.signTypedData(sub, def, o, {
        args: [...orderRows(q), ...(raw.args ?? []).map((a) => ({ name: `signed ${a.name}`, value: a.value }))],
        notes: ['Predict.fun matches the order off-chain; a match settles on-chain from this sub-wallet.'],
      });
      await ctx.sleep(700, opts?.signal);
      const orderId = String(950_000 + mm.seq++);
      const orderHash = keccak256(toHex(`snap-demo-order:${orderId}:${me}`));
      const price = Number(q.pricePerShare) / 1e18;
      const crosses = input.type === 'market' || (q.side === 'buy' ? price >= (q.outcome.bestAsk ?? 2) : price <= (q.outcome.bestBid ?? -1));
      if (crosses) {
        // Taker fill: the legacy fee is taken in shares on a buy, in USDT on a sell.
        const feeShares = q.side === 'buy' ? (q.shares * BigInt(m.feeRateBps) * BigInt(Math.round(Math.min(price, 1 - price) * 1e6))) / (10_000n * BigInt(Math.max(1, Math.round(price * 1e6)))) : 0n;
        if (q.side === 'buy') {
          const shares = q.shares - feeShares;
          const before = mm.shares[q.outcome.tokenId] ?? 0n;
          mm.avg[q.outcome.tokenId] = before > 0n ? ((mm.avg[q.outcome.tokenId] ?? price) * Number(before) + price * Number(shares)) / Number(before + shares) : price;
          mm.shares[q.outcome.tokenId] = before + shares;
          mm.usdt -= (q.pricePerShare * q.shares) / WEI;
        } else {
          mm.shares[q.outcome.tokenId] = (mm.shares[q.outcome.tokenId] ?? 0n) - q.makerAmount;
          mm.usdt += (q.pricePerShare * q.makerAmount) / WEI - q.maxFee;
        }
        return { hashes, ids: [orderId], orderId, orderHash, detail: `${orderTitle(q)}: filled` };
      }
      mm.orders.push({ id: orderId, hash: orderHash, marketId: m.id, question: m.question, outcome: q.outcome.name, side: q.side, price, shares: Number(q.shares) / 1e18, filled: 0, status: 'OPEN', protocol: 'LEGACY', strategy: 'LIMIT', tokenId: q.outcome.tokenId });
      return { hashes, ids: [orderId], orderId, orderHash, detail: `${orderTitle(q)}: order placed` };
    },
    async orders(sub, o) {
      await ctx.sleep(250, o?.signal);
      const mm = mem(sub);
      return mm.loggedIn ? mm.orders.map((x) => ({ ...x })) : [];
    },
    async cancelOrder(sub, order, opts) {
      const mm = mem(sub);
      const o: ActionOptions = {
        ...opts,
        intent: opts?.intent ?? {
          title: 'Cancel a Predict.fun order',
          rows: [{ label: 'Order', value: order.id }, { label: 'From', value: ctx.address(sub) }],
          private: ['Your main account'],
          public: ['Predict.fun sees this sub-wallet remove the order'],
          feePayer: 'Free: Predict.fun takes it off its book (its signature stays valid on-chain until it expires)',
          steps: [
            { label: 'Log in to Predict.fun', kind: 'message', functionName: 'personal_sign', optional: true },
            { label: 'Remove the order', kind: 'message', functionName: 'Remove order' },
          ],
        },
      };
      // Nothing is signed: the sheet asks first, as live mode does.
      await ctx.confirm(sub, { kind: 'message', functionName: 'Remove order', message: `Remove order ${order.id} from Predict.fun's book`, notes: ["Nothing is signed: SNAP! asks Predict.fun's API, logged in as this sub-wallet, to remove the order."] }, o);
      if (!mm.loggedIn) await login(sub, o);
      await ctx.sleep(500, o.signal);
      const before = mm.orders.length;
      mm.orders = mm.orders.filter((x) => x.id !== order.id);
      return { hashes: [], ids: [order.id], detail: mm.orders.length < before ? 'Order cancelled' : 'The order was already filled or cancelled' };
    },
    positions,
    async redeem(sub, p, opts) {
      const mm = mem(sub);
      const held = mm.shares[p.tokenId] ?? 0n;
      if (!p.resolved) throw new Error('This market has not resolved yet');
      if (held === 0n) throw new Error('This sub-wallet holds none of these shares');
      const me = ctx.address(sub);
      const title = `Redeem ${fmt(held, 18, 2)} ${p.outcome} shares`;
      const o: ActionOptions = {
        ...opts,
        intent: opts?.intent ?? {
          title,
          rows: [
            { label: 'Market', value: p.question },
            { label: 'Outcome', value: `${p.outcome}${p.won ? ' (won)' : ''}` },
            { label: 'Shares', value: fmt(held, 18, 4) },
            { label: 'Pays', value: p.won === false ? 'nothing' : 'its payout in test USDT, to this sub-wallet' },
            { label: 'From', value: me },
          ],
          private: ['That this sub-wallet is yours'],
          public: ["The redemption and the payout, at this sub-wallet's address"],
          feePayer: 'Paid by the sub-wallet, in BNB',
          steps: [{ label: 'Redeem', functionName: 'redeemPositions' }],
        },
      };
      const call = p.isNegRisk
        ? { address: '0x285c1B939380B130D7EBd09467b93faD4BA623Ed' as const, abi: negRiskAdapterAbi, functionName: 'redeemPositions', args: [p.conditionId, p.indexSet === 1 ? [held, 0n] : [0n, held]] }
        : { address: '0x2827AAef52D71910E8FBad2FfeBC1B6C2DA37743' as const, abi: ctfAbi, functionName: 'redeemPositions', args: [PREDICT_USDT.address, zeroHash, p.conditionId, [BigInt(p.indexSet)]] };
      const [r] = await ctx.send(sub, [call], o);
      mm.shares[p.tokenId] = 0n;
      if (p.won) mm.usdt += held;
      return { hashes: [r!.hash], detail: `Redeemed ${fmt(held, 18, 2)} ${p.outcome} shares` };
    },
  };

  async function state(sub: number): Promise<ProtocolState> {
    await ctx.sleep(300);
    const mm = mem(sub);
    const list: ProtocolPosition[] = [];
    const alerts: string[] = [];
    for (const p of await positions(sub)) {
      list.push({
        id: `position:${p.marketId}:${p.tokenId}`,
        label: `${p.question}: ${p.outcome}`,
        kind: 'prediction',
        rows: [
          { label: 'Shares', value: fmt(p.amount, 18, 2) },
          ...(p.averagePrice !== null ? [{ label: 'Average price', value: `${(p.averagePrice * 100).toFixed(1)}¢` }] : []),
          { label: 'Status', value: p.resolved ? (p.won ? 'Won: redeem it' : 'Resolved') : 'Open' },
        ],
        valueUsd: null,
        note: 'Test USDT: worthless, and it cannot come back through the relay',
      });
      if (p.resolved && p.won) alerts.push(`"${p.question}" resolved: redeem your ${p.outcome} shares`);
    }
    for (const o of mm.loggedIn ? mm.orders : []) {
      list.push({
        id: `order:${o.protocol}:${o.id}`,
        label: `${o.side === 'buy' ? 'Buy' : 'Sell'} ${o.outcome}: ${o.question}`,
        kind: 'order',
        rows: [
          { label: 'Price', value: `${(o.price * 100).toFixed(1)}¢` },
          { label: 'Shares', value: `${o.filled.toFixed(2)} of ${o.shares.toFixed(2)} filled` },
          { label: 'Status', value: o.status },
        ],
      });
    }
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
