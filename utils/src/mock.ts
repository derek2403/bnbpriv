import { erc20Abi, getAddress, keccak256, parseAbi, toHex, type HDAccount } from 'viem';

import type {
  AccessApi,
  AccessGrant,
  AccountRef,
  ActionOptions,
  ActivityApi,
  ActivityItem,
  Address,
  Alert,
  AssetSymbol,
  Balance,
  BalancesApi,
  GasApi,
  GasHistoryItem,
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
  SignRequest,
  SigningAccount,
  SwapTicket,
  TxResult,
} from './api.ts';
import { GasAccountEmptyError } from './api.ts';
import { ASSETS, BATCHERS, ZAMA_ACL, assetOf, relayOf } from './chain.ts';
import { createGate, PLACEHOLDER_HANDLE, type ContractCall, type Gate } from './confirm.ts';
import { fundAndWaitWith, fundingDeposit, type FundingPlan } from './funding.ts';
import { dripOptions, gasDripTyped, dripNonce, topUpIntent } from './gas.ts';
import deployment from './generated/deployment-97.json' with { type: 'json' };
import { confidentialAssetAbi, pancakeSwapBatcherAbi, paymentRequestsAbi, snapMarketsAbi, snapPerpsAbi, snapRelayAbi } from './generated/abis.ts';
import { roleOf, type Session } from './keys.ts';
import type { MockLedger } from './protocols/mock-context.ts';
import { MAIN_ACCOUNT } from './protocols/types.ts';
import { aclAbi, grantCalls, revokeCalls, tokenContracts } from './live/access.ts';
import { relayLater } from './live/relay.ts';

/**
 * Mock mode: a stateful, in-memory wallet with sample data and realistic delays, for building the UI before
 * the live code is ready. Actions change the state (a send lowers the balance, a swap settles after a while),
 * so whole flows can be clicked through. Addresses of sub-wallets and receive addresses are derived from the
 * real recovery phrase, so they match what live mode will use.
 */

const unit = (n: number) => BigInt(Math.round(n * 1e6));
/** Demo prices in USD; a stock added to the stocks file later shows at 100 until it gets one here. */
const DEMO_PRICES: Record<string, number> = {
  USDC: 1, BNB: 620.4, NVDA: 141.25, TSLA: 248.9, AAPL: 343.6, MSFT: 461.1, GOOGL: 289.2, AMZN: 269.5, META: 724.3,
  NFLX: 63.5, AMD: 478.6, PLTR: 202.8, COIN: 97.0, MSTR: 58.5,
};
const PRICES = Object.fromEntries(Object.keys(ASSETS).map((s) => [s, DEMO_PRICES[s] ?? 100])) as Record<AssetSymbol, number>;
const priceOf = (asset: AssetSymbol) => PRICES[asset] ?? 100;
/** Every asset at zero, then `demo` on top (for the assets there are). */
const holding = (demo: Record<string, number>) =>
  Object.fromEntries(Object.keys(ASSETS).map((s) => [s, s in demo ? BigInt(Math.round(demo[s]! * 1e6)) : 0n])) as Record<AssetSymbol, bigint>;
const DAY = 86_400_000;

export interface MockDeps {
  session: () => Session;
  speed: number;
  /** SnapConfig.confirm: the demo asks with the same kind of requests as live mode, so it shows the same sheets. */
  confirm?: (request: SignRequest) => Promise<boolean>;
}

/** The demo's stand-in network fee: 100,000 gas at 2 gwei (0.0002 BNB). */
const MOCK_FEE = 100_000n * 2_000_000_000n;
const PH = PLACEHOLDER_HANDLE;
const transferAbi = parseAbi(['function confidentialTransfer(address to, bytes32 encryptedAmount, bytes inputProof) returns (bytes32)']);
const transferAndCallAbi = parseAbi(['function confidentialTransferAndCall(address to, bytes32 encryptedAmount, bytes inputProof, bytes data) returns (bytes32)']);
const unwrapAbi = parseAbi(['function unwrap(address from, address to, bytes32 encryptedAmount, bytes inputProof) returns (bytes32)']);
const wbnbAbi = parseAbi(['function deposit() payable']);
/** The relay an asset moves through (as live: one per asset, chain.ts RELAY_LIST). */
const relayFor = (asset: AssetSymbol) => {
  const r = relayOf(asset);
  if (!r) throw new Error(`${asset} can't move privately yet: it has no relay`);
  return getAddress(r.address);
};
const rateOf = (asset: AssetSymbol) => 10n ** BigInt(assetOf(asset).underlyingDecimals - assetOf(asset).decimals);
/** A mock position id ("p12") as the number the contract would use. */
const idOf = (positionId: string) => BigInt(positionId.replace(/\D/g, '') || '0');

export function createMock({ session, speed, confirm }: MockDeps) {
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
  const privateBal = holding({ USDC: 2450.25, BNB: 1.84, NVDA: 3.2, TSLA: 1.1, AAPL: 1.5, MSFT: 0.8, PLTR: 2.4 });
  const publicBal = holding({ USDC: 120, BNB: 0.21 });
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
        { index: 2, address: s.subWallet(2).address, label: 'PancakeSwap trades', protocol: 'pancakeswap', createdAt: now - 2 * DAY, balances: [{ asset: 'USDC', amount: unit(150), usd: 150 }], gas: 3_000_000_000_000_000n },
        { index: 3, address: s.subWallet(3).address, label: 'Predict.fun bets', protocol: 'predictfun', createdAt: now - 2 * DAY, balances: [{ asset: 'USDC', amount: unit(60), usd: 60 }], gas: 2_000_000_000_000_000n },
        { index: 4, address: s.subWallet(4).address, label: 'Flap coins', protocol: 'flap', createdAt: now - DAY, balances: [{ asset: 'USDC', amount: unit(40), usd: 40 }], gas: 3_000_000_000_000_000n },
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
    // The platforms' positions (Aster, Venus, ...) are not samples here: the demo adapters' own, added by
    // withProtocolPositions (protocols/positions.ts), so Home shows what the user opened in those apps.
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

  const usd = (asset: AssetSymbol, amount: bigint) => (Number(amount) / 1e6) * priceOf(asset);
  const toBalances = (rec: Record<AssetSymbol, bigint>): Balance[] =>
    (Object.keys(rec) as AssetSymbol[]).map((asset) => ({ asset, amount: rec[asset] ?? 0n, usd: usd(asset, rec[asset] ?? 0n) }));
  const spend = (asset: AssetSymbol, amount: bigint) => {
    if (amount <= 0n) throw new Error('Enter an amount above zero');
    if ((privateBal[asset] ?? 0n) < amount) throw new Error(`Not enough private ${asset}`);
    privateBal[asset] -= amount;
  };
  const checkSpend = (asset: AssetSymbol, amount: bigint) => {
    if (amount <= 0n) throw new Error('Enter an amount above zero');
    if ((privateBal[asset] ?? 0n) < amount) throw new Error(`Not enough private ${asset}`);
  };

  // ---------------------------------------------------------------- clear signing
  async function accountOf(account: { address: Address }): Promise<SigningAccount> {
    const address = getAddress(account.address);
    if (address === session().main.address) return { kind: 'main', address };
    const role = roleOf(account);
    if (role?.branch === 'subWallet') {
      subWalletsReady();
      const label = subWallets.find((w) => w.index === role.index)?.label;
      // Websites' sub-wallets are labelled with the site's origin (as live).
      return { kind: 'sub-wallet', address, index: role.index, label, website: label?.startsWith('http') ? label : undefined };
    }
    if (role?.branch === 'receive') return { kind: 'receive', address, index: role.index, label: receives.find((r) => r.index === role.index)?.label };
    return { kind: 'other', address };
  }
  const gate: Gate = createGate({ confirm, accountOf });
  /** Asks the hook about each call in turn, as live mode would before signing them (nothing changes on a no). */
  async function ask(account: HDAccount, calls: ContractCall[], opts?: ActionOptions, later?: string[]) {
    for (const [i, call] of calls.entries()) await gate.transaction(account, call, opts, MOCK_FEE, i === 0 && later ? { later } : undefined);
  }
  const main = () => session().main;

  // ---------------------------------------------------------------- balances
  const balances: BalancesApi = {
    assets: () => Object.values(ASSETS),
    async private() {
      await sleep(400);
      return toBalances(privateBal);
    },
    // The demo balances live in memory, so the last known ones are simply the current ones (no wait).
    async lastKnown() {
      return { balances: toBalances(privateBal), savedAt: Date.now(), ageMs: 0 };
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
        confidentialTokens: (Object.keys(privateBal) as AssetSymbol[]).filter((a) => (privateBal[a] ?? 0n) > 0n),
        publicBalances: toBalances(publicBal),
        transactions: activity.map((a) => ({ ...a, amount: a.kind === 'shield' || a.kind === 'unshield' ? a.amount : null })),
      };
    },
  };

  // ---------------------------------------------------------------- payments
  const payments: PaymentsApi = {
    async shield(asset, amount, opts) {
      if ((publicBal[asset] ?? 0n) < amount) throw new Error(`Not enough public ${asset}`);
      const a = assetOf(asset);
      const raw = amount * rateOf(asset);
      await ask(main(), [
        ...(asset === 'BNB' ? [{ address: a.underlying, abi: wbnbAbi, functionName: 'deposit', value: raw }] : []),
        { address: a.underlying, abi: erc20Abi, functionName: 'approve', args: [a.confidential, raw] },
        { address: a.confidential, abi: confidentialAssetAbi, functionName: 'wrap', args: [main().address, raw] },
      ], opts);
      const r = await tx(opts, PLAIN_STEPS);
      publicBal[asset] -= amount;
      privateBal[asset] += amount;
      log({ kind: 'shield', asset, amount, description: `Shielded ${fmt(amount)} ${asset}` }, r.hash);
      return r;
    },
    async unshield(asset, amount, opts) {
      checkSpend(asset, amount);
      await ask(main(), [{ address: assetOf(asset).confidential, abi: unwrapAbi, functionName: 'unwrap', args: [main().address, main().address, PH, '0x'] }], opts);
      spend(asset, amount);
      const r = await tx(opts, [...DEFAULT_STEPS, ['unwrapping', 2500, 'Waiting for the decryption to release public tokens']]);
      publicBal[asset] += amount;
      log({ kind: 'unshield', asset, amount, description: `Unshielded ${fmt(amount)} ${asset}` }, r.hash);
      return r;
    },
    async send(asset, to, amount, opts) {
      checkSpend(asset, amount);
      await ask(main(), [{ address: assetOf(asset).confidential, abi: transferAbi, functionName: 'confidentialTransfer', args: [getAddress(to), PH, '0x'] }], opts);
      spend(asset, amount);
      const r = await tx(opts);
      log({ kind: 'send', counterparty: to, asset, amount, description: `Sent ${fmt(amount)} ${asset}` }, r.hash);
      return r;
    },
    async createRequest({ asset, amount, memo, privateReceive }, opts) {
      // A private request is off-chain: nothing to sign.
      if (!privateReceive) {
        await ask(main(), [{ address: getAddress(deployment.paymentRequests), abi: paymentRequestsAbi, functionName: 'create', args: [assetOf(asset).confidential, PH, '0x'] }], opts);
      }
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
      checkSpend(r.asset, amount);
      const token = assetOf(r.asset).confidential;
      await ask(main(), [
        r.privateReceive
          ? { address: token, abi: transferAbi, functionName: 'confidentialTransfer', args: [r.payee, PH, '0x'] }
          : { address: token, abi: transferAndCallAbi, functionName: 'confidentialTransferAndCall', args: [getAddress(deployment.paymentRequests), PH, '0x', r.id] },
      ], opts);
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
      const price = priceOf(from) / priceOf(to);
      return { amountOut: BigInt(Math.floor(Number(amountIn) * price * 0.997)), price, fresh: true };
    },
    async swap(from, to, amountIn, opts) {
      const batcher = BATCHERS.find((b) => b.from === from && b.to === to)?.batcher;
      if (!batcher) throw new Error(`No private swap from ${from} to ${to}`);
      checkSpend(from, amountIn);
      await ask(main(), [{ address: assetOf(from).confidential, abi: transferAndCallAbi, functionName: 'confidentialTransferAndCall', args: [getAddress(batcher), PH, '0x', '0x'] }], opts);
      spend(from, amountIn);
      const r = await tx(opts);
      const ticket: SwapTicket = { id: r.hash, from, to, amountIn, batchId: BigInt(40 + swaps.length), createdAt: Date.now() };
      swaps.unshift(ticket);
      swapStatus.set(ticket.id, { state: 'pending' });
      const out = BigInt(Math.floor(Number(amountIn) * (priceOf(from) / priceOf(to)) * 0.996));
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
    async claim(ticket, opts) {
      const batcher = BATCHERS.find((b) => b.from === ticket.from && b.to === ticket.to)?.batcher;
      if (batcher) await ask(main(), [{ address: getAddress(batcher), abi: pancakeSwapBatcherAbi, functionName: 'claim', args: [ticket.batchId, main().address] }], opts);
      return tx(opts, PLAIN_STEPS);
    },
    async history() {
      await sleep(200);
      return [...swaps];
    },
  };

  // ---------------------------------------------------------------- sub-wallets
  /** `scale` shortens the timeline (on-demand funding runs about 5 times faster); `credit` lands the funds once. */
  const relayStates = new Map<string, { started: number; scale: number; credit: () => void }>();
  /** Demo on-demand top-ups: the whole relay timeline in about 11 s. */
  const QUICK = 0.2;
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
  async function fundWith(index: number, asset: AssetSymbol, amount: bigint, scale: number, opts?: ActionOptions): Promise<RelayTicket> {
    const w = sub(index);
    checkSpend(asset, amount);
    await ask(main(), [{ address: relayFor(asset), abi: snapRelayAbi, functionName: 'deposit', args: [PH, PH, '0x'] }], opts, relayLater('to-sub-wallet'));
    spend(asset, amount);
    const r = await tx(opts);
    const ticket: RelayTicket = { id: r.hash, direction: 'to-sub-wallet', subWallet: index, asset, amount, createdAt: Date.now() };
    transfers.unshift(ticket);
    let landed = false;
    const credit = () => {
      if (landed) return;
      landed = true;
      const bal = w.balances.find((b) => b.asset === asset);
      if (bal) (bal.amount += amount), (bal.usd = usd(asset, bal.amount));
      else w.balances.push({ asset, amount, usd: usd(asset, amount) });
      w.gas += 2_000_000_000_000_000n;
    };
    relayStates.set(ticket.id, { started: Date.now(), scale, credit });
    setTimeout(credit, 55_000 * speed * scale);
    log({ kind: 'relay', asset, amount, description: `Funding "${w.label}" through the relay` }, r.hash);
    return ticket;
  }
  /** The demo relay takes no fee and pays the whole amount out. */
  async function planFunding(index: number, asset: AssetSymbol, need: bigint): Promise<FundingPlan> {
    await sleep(150);
    const have = sub(index).balances.find((b) => b.asset === asset)?.amount ?? 0n;
    const shortfall = need > have ? need - have : 0n;
    return { asset, have, need, shortfall, deposit: fundingDeposit(asset, shortfall, 0n, 0n), fee: 0n };
  }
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
    async setApp(index, protocol) {
      const w = sub(index);
      if (protocol) w.protocol = protocol;
      else delete w.protocol;
      delete w.recovered;
    },
    fund: (index, asset, amount, opts) => fundWith(index, asset, amount, 1, opts),
    fundAndWait: (index, asset, amount, opts) =>
      fundAndWaitWith({ ...subWalletsApi, fund: (i, a, x, o) => fundWith(i, a, x, QUICK, o) }, sleep, 1_000, index, asset, amount, opts),
    async acceptSmallCrowd() {},
    async returnFunds(index, asset, opts) {
      const w = sub(index);
      const bal = w.balances.find((b) => b.asset === asset);
      if (!bal || bal.amount === 0n) throw new Error(`"${w.label}" holds no ${asset}`);
      const a = assetOf(asset);
      const s = session().subWallet(index);
      const raw = bal.amount * rateOf(asset);
      await ask(s, [
        { address: relayFor(asset), abi: snapRelayAbi, functionName: 'deposit', args: [PH, PH, '0x'] },
        { address: a.underlying, abi: erc20Abi, functionName: 'approve', args: [a.confidential, raw] },
        { address: a.confidential, abi: confidentialAssetAbi, functionName: 'wrap', args: [s.address, raw] },
      ], opts, relayLater('to-main'));
      const amount = bal.amount;
      bal.amount = 0n;
      const r = await tx(opts);
      const ticket: RelayTicket = { id: r.hash, direction: 'to-main', subWallet: index, asset, amount, createdAt: Date.now() };
      transfers.unshift(ticket);
      let landed = false;
      const credit = () => {
        if (!landed) (landed = true), (privateBal[asset] += amount);
      };
      relayStates.set(ticket.id, { started: Date.now(), scale: 1, credit });
      setTimeout(credit, 55_000 * speed);
      log({ kind: 'relay', asset, amount, description: `Returning funds from "${w.label}"` }, r.hash);
      return ticket;
    },
    async relayStatus(ticket) {
      await sleep(150);
      const s = relayStates.get(ticket.id);
      if (!s) return { state: 'failed' };
      const elapsed = (Date.now() - s.started) / Math.max(speed * s.scale, 1e-6);
      let state: RelayStatus['state'] = 'depositing';
      for (const [at, st] of RELAY_TIMELINE) if (elapsed >= at) state = st;
      const status: RelayStatus = { state };
      if (state === 'waiting-bucket') status.bucketFill = { have: Math.min(32, 24 + Math.floor((elapsed - 5_000) / 2_000)), need: 32 };
      if (state === 'waiting-delay') status.readyAt = s.started + 35_000 * speed * s.scale;
      if (state === 'done') s.credit();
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
    async revokeApproval(index, token, spender, opts) {
      sub(index);
      const confidential = Object.values(ASSETS).some((a) => getAddress(a.confidential) === getAddress(token));
      await ask(session().subWallet(index), [
        confidential
          ? { address: token, abi: confidentialAssetAbi, functionName: 'setOperator', args: [spender, 0] }
          : { address: token, abi: erc20Abi, functionName: 'approve', args: [spender, 0n] },
      ], opts);
      return tx(opts, PLAIN_STEPS);
    },
  };

  // ---------------------------------------------------------------- portfolio
  const allPositions = () => [...positions].sort((a, b) => b.risk - a.risk);
  const portfolio: PortfolioApi = {
    async summary() {
      subWalletsReady();
      await sleep(600);
      const privateUsd = (Object.keys(privateBal) as AssetSymbol[]).reduce((t, a) => t + usd(a, privateBal[a] ?? 0n), 0);
      const subWalletsUsd = subWallets.flatMap((s) => s.balances).reduce((t, b) => t + usd(b.asset, b.amount), 0);
      // Test money (a platform's faucet money) is listed, never counted.
      const counted = positions.filter((p) => !p.testOnly);
      const positionsUsd = counted.reduce((t, p) => t + (p.marginUsd ?? p.sizeUsd) + p.pnlUsd, 0);
      const exposure = new Map<string, number>();
      for (const a of Object.keys(privateBal) as AssetSymbol[]) exposure.set(a, usd(a, privateBal[a] ?? 0n));
      for (const p of counted) exposure.set(p.market, (exposure.get(p.market) ?? 0) + (p.side === 'short' ? -p.sizeUsd : p.sizeUsd));
      return {
        totalUsd: privateUsd + subWalletsUsd + positionsUsd,
        privateUsd,
        subWalletsUsd,
        positionsUsd,
        pnlUsd: counted.reduce((t, p) => t + p.pnlUsd, 0),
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
      checkSpend('USDC', order.margin);
      await ask(main(), [{
        address: getAddress(deployment.perps), abi: snapPerpsAbi, functionName: 'placeOrder',
        args: [BigInt(order.market), PH, PH, PH, PH, PH, PH, '0x'], value: 2n * 10n ** 14n,
      }], opts);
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
      await ask(main(), [{ address: getAddress(deployment.perps), abi: snapPerpsAbi, functionName: 'requestClose', args: [idOf(positionId)] }], opts);
      const r = await tx(opts, [...PLAIN_STEPS, ['decrypting', 2000, 'Waiting for the close check']]);
      positions.splice(i, 1);
      privateBal.USDC += unit(Math.max(0, (p.marginUsd ?? 0) + p.pnlUsd));
      log({ kind: 'perp', asset: 'USDC', amount: unit((p.marginUsd ?? 0) + p.pnlUsd), description: `Closed ${p.side} ${p.market}` }, r.hash);
      return r;
    },
    async setRules(positionId, rules, opts) {
      const p = positions.find((x) => x.id === positionId);
      if (!p) throw new Error('Unknown position');
      await ask(main(), [{ address: getAddress(deployment.perps), abi: snapPerpsAbi, functionName: 'updateTriggers', args: [idOf(positionId), PH, PH, '0x', '0x'] }], opts);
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
      checkSpend('USDC', amount);
      await ask(main(), [{ address: getAddress(deployment.markets), abi: snapMarketsAbi, functionName: 'stake', args: [BigInt(marketId), m.outcomes.map(() => PH), '0x'] }], opts);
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
      await ask(main(), [{ address: getAddress(deployment.markets), abi: snapMarketsAbi, functionName: 'claim', args: [BigInt(marketId)] }], opts);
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
      const until = BigInt(Math.floor(Date.now() / 1000) + days * 86_400);
      await ask(main(), [{ address: ZAMA_ACL, abi: aclAbi, functionName: 'multicall', args: [grantCalls(getAddress(viewer), until)] }], opts);
      const r = await tx(opts, PLAIN_STEPS);
      grants.push({ viewer, label, until: Date.now() + days * DAY });
      return r;
    },
    async revoke(viewer, opts) {
      const calls = revokeCalls(getAddress(viewer), tokenContracts().map((token) => ({ token, expiry: 1n })));
      await ask(main(), [{ address: ZAMA_ACL, abi: aclAbi, functionName: 'multicall', args: [calls] }], opts);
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

  /** The demo sub-wallets' balances, for the in-app protocol adapters (protocols/mock-context.ts). */
  /** The demo main account's public BNB in wei (publicBal keeps 6-decimal units). */
  const WEI_PER_UNIT = 10n ** 12n;
  const ledger: MockLedger = {
    balance: (i, asset) => (i === MAIN_ACCOUNT ? (publicBal[asset] ?? 0n) : (sub(i).balances.find((b) => b.asset === asset)?.amount ?? 0n)),
    adjust(i, asset, delta) {
      if (i === MAIN_ACCOUNT) {
        const next = (publicBal[asset] ?? 0n) + delta;
        if (next < 0n) throw new Error(`Your main account doesn't hold enough public ${asset}`);
        publicBal[asset] = next;
        return;
      }
      const w = sub(i);
      let bal = w.balances.find((b) => b.asset === asset);
      const next = (bal?.amount ?? 0n) + delta;
      if (next < 0n) throw new Error(`"${w.label}" doesn't hold enough ${asset}`);
      if (!bal) w.balances.push((bal = { asset, amount: 0n, usd: 0 }));
      bal.amount = next;
      bal.usd = usd(asset, next);
    },
    gas: (i) => (i === MAIN_ACCOUNT ? (publicBal.BNB ?? 0n) * WEI_PER_UNIT : sub(i).gas),
    spendGas(i, wei) {
      if (i === MAIN_ACCOUNT) {
        const units = (wei + WEI_PER_UNIT - 1n) / WEI_PER_UNIT;
        if ((publicBal.BNB ?? 0n) < units) throw new Error('Your main account has too little BNB for the network fee');
        publicBal.BNB -= units;
        return;
      }
      const w = sub(i);
      if (w.gas < wei) throw new Error(`"${w.label}" has too little BNB for the network fee`);
      w.gas -= wei;
    },
    addGas(i, wei) {
      if (i === MAIN_ACCOUNT) publicBal.BNB = (publicBal.BNB ?? 0n) + wei / WEI_PER_UNIT;
      else sub(i).gas += wei;
    },
  };

  // ---------------------------------------------------------------- the gas station
  const STATION = fakeAddress('snap-gas-station');
  const BNB_USD = PRICES.BNB ?? 620.4;
  const GAS_INFO = { enabled: true, station: STATION, feeBps: 500, minTopUp: unit(1), maxDripWei: 5_000_000_000_000_000n, bnbUsd: BNB_USD };
  /** The station's own transfer: 21,000 gas at 2 gwei. */
  const DRIP_GAS_WEI = 21_000n * 2_000_000_000n;
  let gasBalance = unit(2.4);
  const gasHistory: GasHistoryItem[] = [
    { at: now - 4 * DAY, kind: 'topup', amount: unit(3), usd: 3, hash: fakeHash() },
    { at: now - 2 * DAY, kind: 'drip', amount: unit(0.6), usd: 0.6, hash: fakeHash() },
  ];
  const gasRefAddress = (ref: AccountRef): Address => {
    if (ref.kind === 'main') return main().address;
    if (ref.kind === 'subWallet') return sub(ref.index).address;
    throw new Error('The demo gas station only serves the main account and sub-wallets');
  };
  const gasIndex = (ref: AccountRef) => (ref.kind === 'main' ? MAIN_ACCOUNT : ref.kind === 'subWallet' ? ref.index : NaN);
  const gas: GasApi = {
    async info() {
      await sleep(150);
      return { ...GAS_INFO };
    },
    async account() {
      await sleep(400);
      subWalletsReady();
      const history = gasHistory.map((h) => {
        if (!h.to) return { ...h };
        const w = subWallets.find((x) => x.address === h.to);
        const account = h.to === main().address ? { kind: 'main' as const } : w ? { kind: 'subWallet' as const, index: w.index, label: w.label } : undefined;
        return { ...h, ...(account ? { account } : {}) };
      }).sort((a, c) => c.at - a.at);
      return { balance: gasBalance, balanceUsd: Number(gasBalance) / 1e6, history, pending: 0 };
    },
    async topUp(amount, opts) {
      if (amount < GAS_INFO.minTopUp) throw new Error(`Top up at least ${fmt(GAS_INFO.minTopUp)} USDC`);
      checkSpend('USDC', amount);
      const o = { ...opts, intent: opts?.intent ?? topUpIntent(amount, STATION) };
      await ask(main(), [{ address: assetOf('USDC').confidential, abi: transferAbi, functionName: 'confidentialTransfer', args: [STATION, PH, '0x'] }], o);
      spend('USDC', amount);
      const r = await tx(o);
      gasBalance += amount;
      gasHistory.unshift({ at: Date.now(), kind: 'topup', amount, usd: Number(amount) / 1e6, hash: r.hash });
      log({ kind: 'send', counterparty: STATION, asset: 'USDC', amount, description: `Topped up the gas account with ${fmt(amount)} USDC` }, r.hash);
      return { ...r, credited: true, amount, balanceUsd: Number(gasBalance) / 1e6 };
    },
    async ensureGas(ref, wantWei, opts) {
      const to = gasRefAddress(ref);
      const i = gasIndex(ref);
      const have = ledger.gas(i);
      const want = wantWei > GAS_INFO.maxDripWei ? GAS_INFO.maxDripWei : wantWei;
      if (have >= want) return { toppedUp: false };
      const sent = want - have;
      // The BNB sent and the station's own transfer at the station's BNB price, plus its fee, in micro-USD.
      const price = BigInt(Math.round(BNB_USD * 1e6));
      const cost = (((sent + DRIP_GAS_WEI) * price) / 10n ** 18n) * BigInt(10_000 + GAS_INFO.feeBps) / 10_000n + 1n;
      if (gasBalance < cost) throw new GasAccountEmptyError(`it holds $${fmt(gasBalance)}, this needs $${fmt(cost)}`);
      const m = main();
      const typed = gasDripTyped({ main: m.address, to, wantWei: want, nonce: dripNonce(), deadline: BigInt(Math.floor(Date.now() / 1000) + 600) });
      await gate.typedData(m, typed, dripOptions(opts, ref, to, want));
      opts?.onProgress?.({ step: 'sending', detail: 'Getting the network fee from your gas account' });
      await sleep(800, opts?.signal);
      const hash = fakeHash();
      ledger.addGas(i, sent);
      gasBalance -= cost;
      gasHistory.unshift({ at: Date.now(), kind: 'drip', amount: cost, usd: Number(cost) / 1e6, to, hash });
      return { toppedUp: true, hash, sentWei: sent, costUsd: Number(cost) / 1e6, balanceUsd: Number(gasBalance) / 1e6 };
    },
  };

  return {
    gate,
    ledger,
    /** For the in-app protocols' on-demand funding (protocols/mock-context.ts). */
    funding: { planFunding, fundAndWait: subWalletsApi.fundAndWait },
    areas: { balances, payments, swaps: swapsApi, subWallets: subWalletsApi, portfolio, perps, markets, activity: activityApi, access, gas },
  };
}

function fmt(amount: bigint) {
  return (Number(amount) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 });
}
