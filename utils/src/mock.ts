import { keccak256, toHex } from 'viem';

import type {
  AccessApi,
  AccessGrant,
  ActionOptions,
  ActivityApi,
  ActivityItem,
  Address,
  Alert,
  AssetSymbol,
  Balance,
  BalancesApi,
  Hex,
  MarketsApi,
  PaymentRequest,
  PaymentsApi,
  PerpMarket,
  PerpsApi,
  PortfolioApi,
  Position,
  PredictionMarket,
  ReceiveAddress,
  RelayStatus,
  RelayTicket,
  Step,
  SubWallet,
  SubWalletsApi,
  SwapsApi,
  SwapStatus,
  SwapTicket,
  TxResult,
} from './api.ts';
import { ASSETS, BATCHERS } from './chain.ts';
import type { Session } from './keys.ts';

/**
 * Mock mode: a stateful, in-memory wallet with sample data and realistic delays, for building the UI before
 * the live code is ready. Actions change the state (a send lowers the balance, a swap settles after a while),
 * so whole flows can be clicked through. Addresses of sub-wallets and receive addresses are derived from the
 * real recovery phrase, so they match what live mode will use.
 */

const unit = (n: number) => BigInt(Math.round(n * 1e6));
const PRICES: Record<AssetSymbol, number> = { USDC: 1, BNB: 620.4, NVDA: 141.25, TSLA: 248.9 };
const DAY = 86_400_000;

export interface MockDeps {
  session: () => Session;
  speed: number;
}

export function createMock({ session, speed }: MockDeps) {
  const sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const t = setTimeout(resolve, ms * speed);
      signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(signal.reason);
      });
    });
  let nonce = 0;
  const fakeHash = (): Hex => keccak256(toHex(`snap-mock-${Date.now()}-${nonce++}`));
  const fakeAddress = (seed: string): Address => keccak256(toHex(seed)).slice(0, 42) as Address;
  /** Walks through the steps of a transaction, reporting each. Encryption is the slow one (mixnet). */
  async function tx(opts: ActionOptions | undefined, steps: [Step, number, string?][] = DEFAULT_STEPS): Promise<TxResult> {
    for (const [step, ms, detail] of steps) {
      opts?.onProgress?.({ step, detail });
      await sleep(ms, opts?.signal);
    }
    return { hash: fakeHash() };
  }
  const DEFAULT_STEPS: [Step, number, string?][] = [
    ['encrypting', 2500, 'Hiding the amount (about 35 s through the mixnet)'],
    ['signing', 300],
    ['sending', 600],
    ['confirming', 1500],
  ];
  const PLAIN_STEPS: [Step, number, string?][] = [['signing', 300], ['sending', 600], ['confirming', 1500]];

  // ---------------------------------------------------------------- state
  const now = Date.now();
  const privateBal: Record<AssetSymbol, bigint> = { USDC: unit(2450.25), BNB: unit(1.84), NVDA: unit(3.2), TSLA: unit(1.1) };
  const publicBal: Record<AssetSymbol, bigint> = { USDC: unit(120), BNB: unit(0.21), NVDA: 0n, TSLA: 0n };
  const subWallets: SubWallet[] = [];
  const subWalletsReady = (() => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const s = session();
      subWallets.push(
        { index: 0, address: s.subWallet(0).address, label: 'Aster perps', protocol: 'aster', createdAt: now - 6 * DAY, balances: [{ asset: 'USDC', amount: unit(310), usd: 310 }], gas: 4_000_000_000_000_000n },
        { index: 1, address: s.subWallet(1).address, label: 'Venus lending', protocol: 'venus', createdAt: now - 3 * DAY, balances: [{ asset: 'USDC', amount: unit(0), usd: 0 }], gas: 2_500_000_000_000_000n },
      );
    };
  })();
  const receives: ReceiveAddress[] = [];
  const requests: (PaymentRequest & { paid: bigint })[] = [];
  const swaps: SwapTicket[] = [];
  const transfers: RelayTicket[] = [];
  const grants: AccessGrant[] = [];
  let positionSeq = 10;

  const perpMarkets: PerpMarket[] = [
    { id: 0, symbol: 'BTC', markPrice: 97_350, change24h: 1.8, maxLeverage: 20, testOnly: false },
    { id: 1, symbol: 'ETH', markPrice: 3_412, change24h: -0.6, maxLeverage: 20, testOnly: false },
    { id: 2, symbol: 'BNB', markPrice: 620.4, change24h: 0.9, maxLeverage: 10, testOnly: false },
    { id: 3, symbol: 'NVDA', markPrice: 141.25, change24h: 2.4, maxLeverage: 5, testOnly: true },
    { id: 4, symbol: 'TSLA', markPrice: 248.9, change24h: -3.1, maxLeverage: 5, testOnly: true },
  ];
  const positions: Position[] = [
    { id: 'p1', venue: 'snap-perps', holder: 'main', kind: 'perp', market: 'BTC', side: 'long', sizeUsd: 5_000, entryPrice: 94_200, markPrice: 97_350, pnlUsd: 167.2, marginUsd: 500, liquidationPrice: 85_600, risk: 0.12, stopLoss: 91_000, takeProfit: 105_000 },
    { id: 'p2', venue: 'snap-perps', holder: 'main', kind: 'perp', market: 'NVDA', side: 'short', sizeUsd: 1_200, entryPrice: 138.1, markPrice: 141.25, pnlUsd: -27.4, marginUsd: 300, liquidationPrice: 168.5, risk: 0.31 },
    { id: 'p3', venue: 'snap-markets', holder: 'main', kind: 'prediction', market: 'BTC above $100k on 31 Jan?', side: 'yes', sizeUsd: 80, pnlUsd: 0, risk: 0 },
    { id: 'p4', venue: 'aster', holder: { subWallet: 0 }, kind: 'perp', market: 'ETH', side: 'long', sizeUsd: 2_400, entryPrice: 3_520, markPrice: 3_412, pnlUsd: -73.6, marginUsd: 240, liquidationPrice: 3_210, risk: 0.71, stopLoss: 3_300 },
    { id: 'p5', venue: 'venus', holder: { subWallet: 1 }, kind: 'lending', market: 'USDC supply', sizeUsd: 1_000, pnlUsd: 3.1, risk: 0 },
  ];
  const predictionMarkets: PredictionMarket[] = [
    { id: 0, question: 'BTC above $100k on 31 January?', outcomes: ['Yes', 'No'], closesAt: now + 40 * DAY, totals: [null, null] },
    { id: 1, question: 'Will BNB Chain process more than 20M transactions on 1 February?', outcomes: ['Yes', 'No'], closesAt: now + 41 * DAY, totals: [null, null] },
    { id: 2, question: 'NVDA closes higher on 9 January than on 2 January?', outcomes: ['Yes', 'No'], closesAt: now - 2 * DAY, winner: 0, totals: [unit(12_400), unit(8_150)] },
  ];
  const stakes = new Map<number, { outcome: number; amount: bigint }>();
  const activity: ActivityItem[] = [
    { id: 'a1', kind: 'receive', at: now - 2 * 3_600_000, hash: fakeHash(), counterparty: fakeAddress('shop'), asset: 'USDC', amount: unit(45), description: 'Payment for "Dinner"' },
    { id: 'a2', kind: 'swap', at: now - 26 * 3_600_000, hash: fakeHash(), asset: 'USDC', amount: unit(500), description: 'Swapped 500 USDC for 3.52 NVDA' },
    { id: 'a3', kind: 'relay', at: now - 3 * DAY, hash: fakeHash(), asset: 'USDC', amount: unit(1_000), description: 'Funded "Venus lending" through the relay' },
    { id: 'a4', kind: 'shield', at: now - 5 * DAY, hash: fakeHash(), asset: 'USDC', amount: unit(3_000), description: 'Shielded 3,000 USDC' },
    { id: 'a5', kind: 'send', at: now - 6 * DAY, hash: fakeHash(), counterparty: fakeAddress('linh-friend'), asset: 'USDC', amount: unit(120), description: 'Sent 120 USDC' },
  ];
  const log = (item: Omit<ActivityItem, 'id' | 'at' | 'hash'>, hash: Hex) =>
    activity.unshift({ ...item, id: `a${activity.length + 1}`, at: Date.now(), hash });

  const usd = (asset: AssetSymbol, amount: bigint) => (Number(amount) / 1e6) * PRICES[asset];
  const toBalances = (rec: Record<AssetSymbol, bigint>): Balance[] =>
    (Object.keys(rec) as AssetSymbol[]).map((asset) => ({ asset, amount: rec[asset], usd: usd(asset, rec[asset]) }));
  const spend = (asset: AssetSymbol, amount: bigint) => {
    if (amount <= 0n) throw new Error('Enter an amount above zero');
    if (privateBal[asset] < amount) throw new Error(`Not enough private ${asset}`);
    privateBal[asset] -= amount;
  };

  // ---------------------------------------------------------------- balances
  const balances: BalancesApi = {
    assets: () => Object.values(ASSETS),
    async private() {
      await sleep(400);
      return toBalances(privateBal);
    },
    async public() {
      await sleep(200);
      return toBalances(publicBal);
    },
    async prices() {
      await sleep(100);
      return { ...PRICES };
    },
    async publicView(address) {
      await sleep(300);
      return {
        address: address ?? session().main.address,
        confidentialTokens: (Object.keys(privateBal) as AssetSymbol[]).filter((a) => privateBal[a] > 0n),
        publicBalances: toBalances(publicBal),
        transactions: activity.map((a) => ({ ...a, amount: a.kind === 'shield' || a.kind === 'unshield' ? a.amount : null })),
      };
    },
  };

  // ---------------------------------------------------------------- payments
  const payments: PaymentsApi = {
    async shield(asset, amount, opts) {
      if (publicBal[asset] < amount) throw new Error(`Not enough public ${asset}`);
      const r = await tx(opts, PLAIN_STEPS);
      publicBal[asset] -= amount;
      privateBal[asset] += amount;
      log({ kind: 'shield', asset, amount, description: `Shielded ${fmt(amount)} ${asset}` }, r.hash);
      return r;
    },
    async unshield(asset, amount, opts) {
      spend(asset, amount);
      const r = await tx(opts, [...DEFAULT_STEPS, ['unwrapping', 2500, 'Waiting for the decryption to release public tokens']]);
      publicBal[asset] += amount;
      log({ kind: 'unshield', asset, amount, description: `Unshielded ${fmt(amount)} ${asset}` }, r.hash);
      return r;
    },
    async send(asset, to, amount, opts) {
      spend(asset, amount);
      const r = await tx(opts);
      log({ kind: 'send', counterparty: to, asset, amount, description: `Sent ${fmt(amount)} ${asset}` }, r.hash);
      return r;
    },
    async createRequest({ asset, amount, memo, privateReceive }, opts) {
      await tx(opts);
      const payee = privateReceive ? (await payments.newReceiveAddress(memo)).address : session().main.address;
      const id = keccak256(toHex(`request-${requests.length}-${Date.now()}`));
      const req = { id, asset, amount, memo, payee, privateReceive: !!privateReceive, link: `snap://pay/${id}`, createdAt: Date.now(), paid: 0n };
      requests.unshift(req);
      return req;
    },
    async requests() {
      await sleep(200);
      return requests.map(({ paid: _paid, ...r }) => r);
    },
    async requestStatus(id) {
      await sleep(1500, undefined); // a user decryption
      const r = requests.find((x) => x.id === id);
      if (!r) throw new Error('Unknown request');
      return { paid: r.paid, paidInFull: r.paid >= r.amount };
    },
    async parseRequestLink(link) {
      await sleep(300);
      const id = link.split('/').pop() as Hex;
      const r = requests.find((x) => x.id === id);
      if (!r) throw new Error('That payment link is not valid');
      const { paid: _paid, ...rest } = r;
      return rest;
    },
    async payRequest(id, amount, opts) {
      const r = requests.find((x) => x.id === id);
      if (!r) throw new Error('Unknown request');
      spend(r.asset, amount);
      const res = await tx(opts);
      r.paid += amount;
      log({ kind: 'request', counterparty: r.payee, asset: r.asset, amount, description: `Paid a request${r.memo ? ` for "${r.memo}"` : ''}` }, res.hash);
      return res;
    },
    async newReceiveAddress(label) {
      await sleep(150);
      const index = receives.length;
      const addr: ReceiveAddress = { index, address: session().receive(index).address, label, createdAt: Date.now(), status: 'waiting' };
      receives.unshift(addr);
      // Simulate a payer paying after a while, then the money moving through the relay.
      setTimeout(() => ((addr.status = 'paid'), (addr.received = [{ asset: 'USDC', amount: unit(25), usd: 25 }])), 20_000 * speed);
      setTimeout(() => (addr.status = 'moving'), 30_000 * speed);
      setTimeout(() => ((addr.status = 'arrived'), (privateBal.USDC += unit(24.9))), 60_000 * speed);
      return { ...addr };
    },
    async receiveAddresses() {
      await sleep(200);
      return receives.map((r) => ({ ...r }));
    },
  };

  // ---------------------------------------------------------------- swaps
  const swapStatus = new Map<string, SwapStatus>();
  const swapsApi: SwapsApi = {
    pairs: () => BATCHERS.map((b) => ({ ...b })),
    async quote(from, to, amountIn) {
      await sleep(250);
      const price = PRICES[from] / PRICES[to];
      return { amountOut: BigInt(Math.floor(Number(amountIn) * price * 0.997)), price, fresh: true };
    },
    async swap(from, to, amountIn, opts) {
      if (!BATCHERS.some((b) => b.from === from && b.to === to)) throw new Error(`No private swap from ${from} to ${to}`);
      spend(from, amountIn);
      const r = await tx(opts);
      const ticket: SwapTicket = { id: r.hash, from, to, amountIn, batchId: BigInt(40 + swaps.length), createdAt: Date.now() };
      swaps.unshift(ticket);
      swapStatus.set(ticket.id, { state: 'pending' });
      const out = BigInt(Math.floor(Number(amountIn) * (PRICES[from] / PRICES[to]) * 0.996));
      setTimeout(() => swapStatus.set(ticket.id, { state: 'dispatched', batchTotal: amountIn + unit(0.58) }), 15_000 * speed);
      setTimeout(() => {
        swapStatus.set(ticket.id, { state: 'claimed', amountOut: out, batchTotal: amountIn + unit(0.58) });
        privateBal[to] += out;
        log({ kind: 'swap', asset: from, amount: amountIn, description: `Swapped ${fmt(amountIn)} ${from} for ${fmt(out)} ${to}` }, r.hash);
      }, 45_000 * speed);
      return ticket;
    },
    async status(ticket) {
      await sleep(200);
      return swapStatus.get(ticket.id) ?? { state: 'pending' };
    },
    async claim(_ticket, opts) {
      return tx(opts, PLAIN_STEPS);
    },
    async history() {
      await sleep(200);
      return [...swaps];
    },
  };

  // ---------------------------------------------------------------- sub-wallets
  const relayStates = new Map<string, { started: number }>();
  const RELAY_TIMELINE: [number, RelayStatus['state']][] = [
    [0, 'depositing'],
    [5_000, 'waiting-bucket'],
    [20_000, 'waiting-delay'],
    [35_000, 'withdrawing'],
    [45_000, 'unwrapping'],
    [55_000, 'done'],
  ];
  const sub = (index: number) => {
    subWalletsReady();
    const w = subWallets.find((s) => s.index === index);
    if (!w) throw new Error(`No sub-wallet ${index}`);
    return w;
  };
  const subWalletsApi: SubWalletsApi = {
    async list() {
      subWalletsReady();
      await sleep(400);
      return subWallets.map((s) => ({ ...s, balances: [...s.balances] }));
    },
    async create(label, protocol) {
      subWalletsReady();
      await sleep(150);
      const index = subWallets.length;
      const w: SubWallet = { index, address: session().subWallet(index).address, label, protocol, createdAt: Date.now(), balances: [], gas: 0n };
      subWallets.push(w);
      return { ...w };
    },
    async rename(index, label) {
      sub(index).label = label;
    },
    async fund(index, asset, amount, opts) {
      const w = sub(index);
      spend(asset, amount);
      const r = await tx(opts);
      const ticket: RelayTicket = { id: r.hash, direction: 'to-sub-wallet', subWallet: index, asset, amount, createdAt: Date.now() };
      transfers.unshift(ticket);
      relayStates.set(ticket.id, { started: Date.now() });
      setTimeout(() => {
        const bal = w.balances.find((b) => b.asset === asset);
        if (bal) bal.amount += amount;
        else w.balances.push({ asset, amount, usd: usd(asset, amount) });
        w.gas += 2_000_000_000_000_000n;
      }, 55_000 * speed);
      log({ kind: 'relay', asset, amount, description: `Funding "${w.label}" through the relay` }, r.hash);
      return ticket;
    },
    async returnFunds(index, asset, opts) {
      const w = sub(index);
      const bal = w.balances.find((b) => b.asset === asset);
      if (!bal || bal.amount === 0n) throw new Error(`"${w.label}" holds no ${asset}`);
      const amount = bal.amount;
      bal.amount = 0n;
      const r = await tx(opts);
      const ticket: RelayTicket = { id: r.hash, direction: 'to-main', subWallet: index, asset, amount, createdAt: Date.now() };
      transfers.unshift(ticket);
      relayStates.set(ticket.id, { started: Date.now() });
      setTimeout(() => (privateBal[asset] += amount), 55_000 * speed);
      log({ kind: 'relay', asset, amount, description: `Returning funds from "${w.label}"` }, r.hash);
      return ticket;
    },
    async relayStatus(ticket) {
      await sleep(150);
      const s = relayStates.get(ticket.id);
      if (!s) return { state: 'failed' };
      const elapsed = (Date.now() - s.started) / Math.max(speed, 1e-6);
      let state: RelayStatus['state'] = 'depositing';
      for (const [at, st] of RELAY_TIMELINE) if (elapsed >= at) state = st;
      const status: RelayStatus = { state };
      if (state === 'waiting-bucket') status.bucketFill = { have: Math.min(32, 24 + Math.floor((elapsed - 5_000) / 2_000)), need: 32 };
      if (state === 'waiting-delay') status.readyAt = s.started + 35_000 * speed;
      return status;
    },
    async transfers() {
      await sleep(150);
      return [...transfers];
    },
    async approvals(index) {
      sub(index);
      await sleep(300);
      return index === 0
        ? [{ token: ASSETS.USDC.underlying, tokenSymbol: 'USDC', spender: fakeAddress('aster-router'), spenderName: 'Aster router', allowance: null }]
        : [];
    },
    async revokeApproval(index, _token, _spender, opts) {
      sub(index);
      return tx(opts, PLAIN_STEPS);
    },
  };

  // ---------------------------------------------------------------- portfolio
  const allPositions = () => [...positions].sort((a, b) => b.risk - a.risk);
  const portfolio: PortfolioApi = {
    async summary() {
      subWalletsReady();
      await sleep(600);
      const privateUsd = (Object.keys(privateBal) as AssetSymbol[]).reduce((t, a) => t + usd(a, privateBal[a]), 0);
      const subWalletsUsd = subWallets.flatMap((s) => s.balances).reduce((t, b) => t + usd(b.asset, b.amount), 0);
      const positionsUsd = positions.reduce((t, p) => t + (p.marginUsd ?? p.sizeUsd) + p.pnlUsd, 0);
      const exposure = new Map<string, number>();
      for (const a of Object.keys(privateBal) as AssetSymbol[]) exposure.set(a, usd(a, privateBal[a]));
      for (const p of positions) exposure.set(p.market, (exposure.get(p.market) ?? 0) + (p.side === 'short' ? -p.sizeUsd : p.sizeUsd));
      return {
        totalUsd: privateUsd + subWalletsUsd + positionsUsd,
        privateUsd,
        subWalletsUsd,
        positionsUsd,
        pnlUsd: positions.reduce((t, p) => t + p.pnlUsd, 0),
        exposure: [...exposure].map(([asset, v]) => ({ asset, usd: v })).sort((a, b) => Math.abs(b.usd) - Math.abs(a.usd)),
      };
    },
    async positions() {
      await sleep(500);
      return allPositions();
    },
    async alerts() {
      await sleep(200);
      const out: Alert[] = [];
      for (const p of positions) {
        if (p.risk >= 0.6) out.push({ id: `al-${p.id}`, level: 'danger', message: `${p.market} ${p.side ?? ''} is close to liquidation (${p.liquidationPrice})`, positionId: p.id, at: Date.now() });
      }
      return out;
    },
  };

  // ---------------------------------------------------------------- perps
  const perps: PerpsApi = {
    async markets() {
      await sleep(250);
      return perpMarkets.map((m) => ({ ...m }));
    },
    async open(order, opts) {
      const m = perpMarkets.find((x) => x.id === order.market);
      if (!m) throw new Error('Unknown market');
      if (order.leverage < 1 || order.leverage > m.maxLeverage) throw new Error(`Leverage must be 1 to ${m.maxLeverage}`);
      spend('USDC', order.margin);
      const r = await tx(opts, [...DEFAULT_STEPS, ['waiting-batch', 3000, 'Waiting for the fill check']]);
      const margin = Number(order.margin) / 1e6;
      const entry = order.limitPrice ?? m.markPrice;
      const move = 1 / order.leverage;
      const id = `p${positionSeq++}`;
      positions.push({
        id, venue: 'snap-perps', holder: 'main', kind: 'perp', market: m.symbol, side: order.side,
        sizeUsd: margin * order.leverage, entryPrice: entry, markPrice: m.markPrice, pnlUsd: 0, marginUsd: margin,
        liquidationPrice: order.side === 'long' ? entry * (1 - move * 0.9) : entry * (1 + move * 0.9),
        risk: 0.05, stopLoss: order.stopLoss, takeProfit: order.takeProfit,
      });
      log({ kind: 'perp', asset: 'USDC', amount: order.margin, description: `Opened ${order.side} ${m.symbol} ${order.leverage}x` }, r.hash);
      return { positionId: id, ...r };
    },
    async close(positionId, opts) {
      const i = positions.findIndex((p) => p.id === positionId && p.venue === 'snap-perps');
      if (i < 0) throw new Error('Unknown position');
      const p = positions[i]!;
      const r = await tx(opts, [...PLAIN_STEPS, ['decrypting', 2000, 'Waiting for the close check']]);
      positions.splice(i, 1);
      privateBal.USDC += unit(Math.max(0, (p.marginUsd ?? 0) + p.pnlUsd));
      log({ kind: 'perp', asset: 'USDC', amount: unit((p.marginUsd ?? 0) + p.pnlUsd), description: `Closed ${p.side} ${p.market}` }, r.hash);
      return r;
    },
    async setRules(positionId, rules, opts) {
      const p = positions.find((x) => x.id === positionId);
      if (!p) throw new Error('Unknown position');
      const r = await tx(opts);
      if (rules.stopLoss !== undefined) p.stopLoss = rules.stopLoss ?? undefined;
      if (rules.takeProfit !== undefined) p.takeProfit = rules.takeProfit ?? undefined;
      return r;
    },
    async positions() {
      await sleep(300);
      return allPositions().filter((p) => p.venue === 'snap-perps');
    },
  };

  // ---------------------------------------------------------------- prediction markets
  const markets: MarketsApi = {
    async list() {
      await sleep(300);
      return predictionMarkets.map((m) => ({ ...m, totals: [...m.totals] }));
    },
    async stake(marketId, outcome, amount, opts) {
      const m = predictionMarkets.find((x) => x.id === marketId);
      if (!m) throw new Error('Unknown market');
      if (m.closesAt < Date.now()) throw new Error('This market is closed');
      spend('USDC', amount);
      const r = await tx(opts);
      const prev = stakes.get(marketId);
      stakes.set(marketId, { outcome, amount: (prev?.amount ?? 0n) + amount });
      positions.push({ id: `p${positionSeq++}`, venue: 'snap-markets', holder: 'main', kind: 'prediction', market: m.question, side: outcome === 0 ? 'yes' : 'no', sizeUsd: Number(amount) / 1e6, pnlUsd: 0, risk: 0 });
      log({ kind: 'prediction', asset: 'USDC', amount, description: `Staked on "${m.question}"` }, r.hash);
      return r;
    },
    async claim(marketId, opts) {
      const m = predictionMarkets.find((x) => x.id === marketId);
      if (!m || m.winner === undefined) throw new Error('This market is not resolved yet');
      return tx(opts);
    },
    async positions() {
      await sleep(300);
      return allPositions().filter((p) => p.venue === 'snap-markets');
    },
  };

  // ---------------------------------------------------------------- activity and access
  const activityApi: ActivityApi = {
    async list(options) {
      await sleep(350);
      return activity.slice(0, options?.limit ?? 50).map((a) => ({ ...a }));
    },
  };
  const access: AccessApi = {
    async grant(viewer, days, label, opts) {
      if (!Number.isInteger(days) || days < 1) throw new Error('Access is granted in whole days');
      const r = await tx(opts, PLAIN_STEPS);
      grants.push({ viewer, label, until: Date.now() + days * DAY });
      return r;
    },
    async revoke(viewer, opts) {
      const r = await tx(opts, PLAIN_STEPS);
      const i = grants.findIndex((g) => g.viewer === viewer);
      if (i >= 0) grants.splice(i, 1);
      return r;
    },
    async list() {
      await sleep(150);
      return grants.filter((g) => g.until > Date.now());
    },
    // Demo: any other address reads as a sample account shared for 30 days.
    async readAs(owner, opts) {
      if (owner.toLowerCase() === session().main.address.toLowerCase()) throw new Error('That is your own account');
      opts?.onProgress?.({ step: 'decrypting', detail: 'Reading the shared balances' });
      await sleep(600);
      return {
        owner,
        until: Date.now() + 30 * DAY,
        balances: toBalances(privateBal),
        transactions: activity.slice(0, 20).map((a) => ({ ...a })),
      };
    },
  };

  return { balances, payments, swaps: swapsApi, subWallets: subWalletsApi, portfolio, perps, markets, activity: activityApi, access };
}

function fmt(amount: bigint) {
  return (Number(amount) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 });
}
