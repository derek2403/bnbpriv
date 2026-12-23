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
  FundItem,
  FundQuote,
  GasApi,
  GasHistoryItem,
  Hex,
  NetworkFee,
  MarketsApi,
  PaymentRequest,
  PaymentsApi,
  PerpMarket,
  PerpsApi,
  PortfolioApi,
  Position,
  PredictionMarket,
  Protocol,
  ReceiveAddress,
  RelayStatus,
  RelayTicket,
  ReturnItem,
  SponsorApi,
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
import { GasAccountEmptyError, NoFeePayerError, noFeePayerText } from './api.ts';
import { ASSETS, BATCHERS, ZAMA_ACL, assetOf, relayOf } from './chain.ts';
import { createGate, followUp, PLACEHOLDER_HANDLE, type ContractCall, type Draft, type Gate } from './confirm.ts';
import { BUNDLED_SUB_ACCOUNT, networkFee, planText } from './sponsor.ts';
import {
  accountName,
  appsOf,
  defaultFundIntent,
  defaultReturnIntent,
  firstProblem,
  fundAndWaitWith,
  fundingDeposit,
  newBatch,
  plainAmount,
  runMany,
  withTotal,
  type FundingPlan,
} from './funding.ts';
import {
  ADVANCE_STEP,
  advanceOptions,
  advanceWant,
  DEFAULT_MAX_ADVANCE_WEI,
  DRIP_STEP,
  dripOptions,
  dripTarget,
  laterGasLines,
  laterGasOf,
  laterStep,
  LaterGasError,
  shortOf,
  TOPUP_USED,
  gasAdvanceTyped,
  gasDripTyped,
  dripNonce,
  gasPlanned,
  gasTopUpStep,
  MAIN_GAS_MARGIN,
  MAIN_GAS_UNITS,
  MainGasError,
  markPlanned,
  NoMainGasError,
  planMainGasFrom,
  topUpIntent,
  viaAdvance,
  weiToMicroUsd,
  withAdvance,
  withMainGas,
  type LaterGas,
  type MainGasCall,
  type MainGasPlan,
} from './gas.ts';
import type { PlannedSignature } from './api.ts';
import deployment from './generated/deployment-97.json' with { type: 'json' };
import { confidentialAssetAbi, pancakeSwapBatcherAbi, paymentRequestsAbi, snapMarketsAbi, snapPerpsAbi, snapRelayAbi } from './generated/abis.ts';
import { roleOf, type Session } from './keys.ts';
import type { MockLedger, MockSponsor } from './protocols/mock-context.ts';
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
  /** SnapConfig.autoGas: the demo gas account pays an account's fee when the account can't. */
  autoGas?: () => boolean;
  /**
   * A demo wallet for the gas cases (default: read from localStorage 'snap-demo-scenario', else the usual one):
   * 'no-gas' has no BNB at the main address and an empty gas account; 'nothing-pays' has no private USDC either.
   */
  scenario?: MockScenario;
}

export type MockScenario = 'default' | 'no-gas' | 'nothing-pays';
/** The demo scenario this page asked for (e2e sets it before the page loads). */
function scenarioFromStorage(): MockScenario {
  try {
    const v = (globalThis as { localStorage?: { getItem(k: string): string | null } }).localStorage?.getItem('snap-demo-scenario');
    return v === 'no-gas' || v === 'nothing-pays' ? v : 'default';
  } catch {
    return 'default';
  }
}

/** The demo's gas price: quoted 0.2 gwei (what BNB testnet takes), offered 1.1× that (as live, gasPrice.ts). */
const MOCK_QUOTED_GAS = 200_000_000n;
const MOCK_GAS_PRICE = (MOCK_QUOTED_GAS * 11n) / 10n;

/** The demo sponsor's fee per batch: 0.02 USDC from the account (or $0.02 from the gas account); the cap signed is twice it. */
const SPONSOR_FEE = 20_000n;
const SPONSOR_MAX = 40_000n;
/** ... or 0.0001 BNB from the account's own BNB (it sends the transaction itself). */
const SPONSOR_BNB_WEI = 100_000_000_000_000n;
/** The gas the demo says a batch takes. */
const SPONSOR_GAS = 400_000n;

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

export function createMock({ session, speed, confirm, autoGas, scenario: scenarioIn }: MockDeps) {
  const scenario = scenarioIn ?? scenarioFromStorage();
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
  const privateBal = holding({ USDC: scenario === 'nothing-pays' ? 0 : 2450.25, BNB: 1.84, NVDA: 3.2, TSLA: 1.1, AAPL: 1.5, MSFT: 0.8, PLTR: 2.4 });
  const publicBal = holding({ USDC: 120, BNB: scenario === 'default' ? 0.21 : 0 });
  const subWallets: SubWallet[] = [];
  const subWalletsReady = (() => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const s = session();
      subWallets.push(
        { index: 0, address: s.subWallet(0).address, label: 'Aster perps', protocol: 'aster', apps: ['aster'], createdAt: now - 6 * DAY, balances: [{ asset: 'USDC', amount: unit(310), usd: 310 }], gas: 4_000_000_000_000_000n },
        { index: 1, address: s.subWallet(1).address, label: 'Venus lending', protocol: 'venus', apps: ['venus'], createdAt: now - 3 * DAY, balances: [{ asset: 'USDC', amount: unit(0), usd: 0 }], gas: 2_500_000_000_000_000n },
        { index: 2, address: s.subWallet(2).address, label: 'PancakeSwap trades', protocol: 'pancakeswap', apps: ['pancakeswap'], createdAt: now - 2 * DAY, balances: [{ asset: 'USDC', amount: unit(150), usd: 150 }], gas: 3_000_000_000_000_000n },
        { index: 3, address: s.subWallet(3).address, label: 'Predict.fun bets', protocol: 'predictfun', apps: ['predictfun'], createdAt: now - 2 * DAY, balances: [{ asset: 'USDC', amount: unit(60), usd: 60 }], gas: 2_000_000_000_000_000n },
        { index: 4, address: s.subWallet(4).address, label: 'Flap coins', protocol: 'flap', apps: ['flap'], createdAt: now - DAY, balances: [{ asset: 'USDC', amount: unit(40), usd: 40 }], gas: 3_000_000_000_000_000n },
      );
    };
  })();
  /** Accounts made for a website (mock-dapp.ts), with its origin, for the sheet's "Account for <host>". */
  const websites = new Map<number, string>();
  const receives: ReceiveAddress[] = [];
  const requests: (PaymentRequest & { paid: bigint })[] = [];
  const swaps: SwapTicket[] = [];
  const transfers: RelayTicket[] = [];
  const grants: AccessGrant[] = [];
  let positionSeq = 10;

  const PERP_KEEPER_WEI = 1_000_000_000_000_000n;
  const PERP_CRYPTO = { maintenanceRate: 0.01, tradingFeeRate: 0.0005, keeperFeeWei: PERP_KEEPER_WEI };
  const PERP_STOCK = { maintenanceRate: 0.02, tradingFeeRate: 0.0008, keeperFeeWei: PERP_KEEPER_WEI };
  const perpMarkets: PerpMarket[] = [
    // The deployed terms (contracts/scripts/deploy-modules.ts): crypto 1% maintenance and 0.05% per side, stocks 2%
    // and 0.08%; keeper fees 2 × 0.0005 BNB per order.
    { id: 0, symbol: 'BTC', markPrice: 97_350, change24h: 1.8, maxLeverage: 20, testOnly: false, ...PERP_CRYPTO },
    { id: 1, symbol: 'ETH', markPrice: 3_412, change24h: -0.6, maxLeverage: 20, testOnly: false, ...PERP_CRYPTO },
    { id: 2, symbol: 'BNB', markPrice: 620.4, change24h: 0.9, maxLeverage: 10, testOnly: false, ...PERP_CRYPTO },
    { id: 3, symbol: 'NVDA', markPrice: 141.25, change24h: 2.4, maxLeverage: 10, testOnly: true, ...PERP_STOCK },
    { id: 4, symbol: 'TSLA', markPrice: 248.9, change24h: -3.1, maxLeverage: 10, testOnly: true, ...PERP_STOCK },
  ];
  const positions: Position[] = [
    { id: 'p1', venue: 'snap-perps', holder: 'main', kind: 'perp', market: 'BTC', side: 'long', sizeUsd: 5_000, entryPrice: 94_200, markPrice: 97_350, pnlUsd: 167.2, marginUsd: 500, liquidationPrice: 85_600, risk: 0.12, stopLoss: 91_000, takeProfit: 105_000 },
    { id: 'p2', venue: 'snap-perps', holder: 'main', kind: 'perp', market: 'NVDA', side: 'short', sizeUsd: 1_200, entryPrice: 138.1, markPrice: 141.25, pnlUsd: -27.4, marginUsd: 300, liquidationPrice: 168.5, risk: 0.31 },
    { id: 'p3', venue: 'snap-markets', holder: 'main', kind: 'prediction', market: 'BTC above $100k on 31 Jan?', side: 'yes', sizeUsd: 80, pnlUsd: 0, risk: 0 },
    // The platforms' positions (Aster, Venus, ...) are not samples here: the demo adapters' own, added by
    // withProtocolPositions (protocols/positions.ts), so Home shows what the user opened in those apps.
  ];
  const predictionMarkets: PredictionMarket[] = [
    { id: 0, question: 'BTC above $100k on 31 January?', outcomes: ['Yes', 'No'], closesAt: now + 40 * DAY, status: 'open', totals: [null, null] },
    { id: 1, question: 'Will BNB Chain process more than 20M transactions on 1 February?', outcomes: ['Yes', 'No'], closesAt: now + 41 * DAY, status: 'open', totals: [null, null] },
    { id: 2, question: 'NVDA closes higher on 9 January than on 2 January?', outcomes: ['Yes', 'No'], closesAt: now - 2 * DAY, status: 'settled', winner: 0, totals: [unit(12_400), unit(8_150)] },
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
      // An account made for a website names it (as live, from the connections record).
      return { kind: 'sub-wallet', address, index: role.index, label, website: websites.get(role.index) };
    }
    if (role?.branch === 'receive') return { kind: 'receive', address, index: role.index, label: receives.find((r) => r.index === role.index)?.label };
    return { kind: 'other', address };
  }
  const gate: Gate = createGate({ confirm, accountOf });
  /** Asks the hook about each call in turn, as live mode would before signing them (nothing changes on a no). */
  async function ask(account: HDAccount, calls: ContractCall[], opts?: ActionOptions, later?: string[], extra?: Partial<Draft>) {
    for (const [i, call] of calls.entries()) {
      const first = i === 0 ? { ...extra, ...(later ? { later } : {}) } : undefined;
      await gate.transaction(account, call, opts, extra?.fee ?? MOCK_FEE, first && Object.keys(first).length ? first : undefined);
    }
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
      const calls: MainGasCall[] = [...(asset === 'BNB' ? (['wbnbDeposit'] as const) : []), 'approve', 'wrap'];
      const g = await mainGasFor(calls, opts, {
        title: `Shield ${asset}`,
        own: [
          ...(asset === 'BNB' ? [{ label: 'Turn BNB into WBNB', functionName: 'deposit', contract: a.underlying, optional: true }] : []),
          { label: `Allow wrapping ${asset}`, functionName: 'approve', contract: a.underlying, optional: true },
          { label: `Make ${asset} private`, functionName: 'wrap', contract: a.confidential },
        ],
      });
      await ask(main(), [
        ...(asset === 'BNB' ? [{ address: a.underlying, abi: wbnbAbi, functionName: 'deposit', value: raw }] : []),
        { address: a.underlying, abi: erc20Abi, functionName: 'approve', args: [a.confidential, raw] },
        { address: a.confidential, abi: confidentialAssetAbi, functionName: 'wrap', args: [main().address, raw] },
      ], g.opts, undefined, g.extra);
      await g.prepare();
      for (const c of calls) await payMainFee(c, g.plan, g.opts);
      const r = await tx(opts, PLAIN_STEPS);
      publicBal[asset] -= amount;
      privateBal[asset] += amount;
      log({ kind: 'shield', asset, amount, description: `Shielded ${fmt(amount)} ${asset}` }, r.hash);
      return r;
    },
    async unshield(asset, amount, opts) {
      checkSpend(asset, amount);
      const g = await mainGasFor(['unwrap'], opts, {
        title: `Unshield ${asset}`,
        own: [{ label: `Unshield ${asset}`, functionName: 'unwrap', contract: assetOf(asset).confidential }],
        spendUsdc: asset === 'USDC' ? amount : 0n,
      });
      await ask(main(), [{ address: assetOf(asset).confidential, abi: unwrapAbi, functionName: 'unwrap', args: [main().address, main().address, PH, '0x'] }], g.opts, undefined, g.extra);
      await g.prepare();
      await payMainFee('unwrap', g.plan, g.opts);
      spend(asset, amount);
      const r = await tx(opts, [...DEFAULT_STEPS, ['unwrapping', 2500, 'Waiting for the decryption to release public tokens']]);
      publicBal[asset] += amount;
      log({ kind: 'unshield', asset, amount, description: `Unshielded ${fmt(amount)} ${asset}` }, r.hash);
      return r;
    },
    async send(asset, to, amount, opts) {
      checkSpend(asset, amount);
      const g = await mainGasFor(['confidentialTransfer'], opts, {
        title: `Send ${asset}`,
        own: [{ label: 'Send', functionName: 'confidentialTransfer', contract: assetOf(asset).confidential }],
        spendUsdc: asset === 'USDC' ? amount : 0n,
      });
      await ask(main(), [{ address: assetOf(asset).confidential, abi: transferAbi, functionName: 'confidentialTransfer', args: [getAddress(to), PH, '0x'] }], g.opts, undefined, g.extra);
      await g.prepare();
      await payMainFee('confidentialTransfer', g.plan, g.opts);
      spend(asset, amount);
      const r = await tx(opts);
      log({ kind: 'send', counterparty: to, asset, amount, description: `Sent ${fmt(amount)} ${asset}` }, r.hash);
      return r;
    },
    async createRequest({ asset, amount, memo, privateReceive }, opts) {
      // A private request is off-chain: nothing to sign.
      if (!privateReceive) {
        // As live: the fee planned first (a transfer-and-call's gas), its steps in the same sheet.
        const g = await mainGasFor(['transferAndCall'], opts, {
          title: `Request ${asset}`,
          own: [{ label: 'Create the request', functionName: 'create', contract: getAddress(deployment.paymentRequests) }],
        });
        await ask(main(), [{ address: getAddress(deployment.paymentRequests), abi: paymentRequestsAbi, functionName: 'create', args: [assetOf(asset).confidential, PH, '0x'] }], g.opts, undefined, g.extra);
        await g.prepare();
        await payMainFee('transferAndCall', g.plan, g.opts);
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
      const kind = r.privateReceive ? 'confidentialTransfer' : 'transferAndCall';
      const g = await mainGasFor([kind], opts, {
        title: `Pay ${r.asset}`,
        own: [{ label: 'Pay', functionName: r.privateReceive ? 'confidentialTransfer' : 'confidentialTransferAndCall', contract: token }],
        spendUsdc: r.asset === 'USDC' ? amount : 0n,
      });
      await ask(main(), [
        r.privateReceive
          ? { address: token, abi: transferAbi, functionName: 'confidentialTransfer', args: [r.payee, PH, '0x'] }
          : { address: token, abi: transferAndCallAbi, functionName: 'confidentialTransferAndCall', args: [getAddress(deployment.paymentRequests), PH, '0x', r.id] },
      ], g.opts, undefined, g.extra);
      await g.prepare();
      await payMainFee(kind, g.plan, g.opts);
      spend(r.asset, amount);
      const res = await tx(opts);
      r.paid += amount;
      log({ kind: 'request', counterparty: r.payee, outgoing: true, asset: r.asset, amount, description: `Paid a request${r.memo ? ` for "${r.memo}"` : ''}` }, res.hash);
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
      setTimeout(() => ((addr.status = 'arrived'), (privateBal.USDC += unit(24.7))), 60_000 * speed);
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
      const g = await mainGasFor(['transferAndCall'], opts, {
        title: `Swap ${from} for ${to}`,
        own: [{ label: 'Swap', functionName: 'confidentialTransferAndCall', contract: assetOf(from).confidential }],
        spendUsdc: from === 'USDC' ? amountIn : 0n,
      });
      await ask(main(), [{ address: assetOf(from).confidential, abi: transferAndCallAbi, functionName: 'confidentialTransferAndCall', args: [getAddress(batcher), PH, '0x', '0x'] }], g.opts, undefined, g.extra);
      await g.prepare();
      await payMainFee('transferAndCall', g.plan, g.opts);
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

  // ---------------------------------------------------------------- sub-wallets (accounts)
  /**
   * The demo accounts keep their tokens in `balances` (6-decimal units) and their BNB in `gas` (native wei, as live
   * reads it: what pays fees and what a BNB payout becomes). The view (list, balancesOf) shows BNB from `gas`.
   */
  /** `scale` shortens the timeline (accounts' transfers and on-demand funding run about 5 times faster); `credit` lands the funds once. */
  const relayStates = new Map<string, { started: number; scale: number; credit: () => void }>();
  /** Accounts' transfers (fundMany, returnMany) and demo on-demand top-ups: the whole relay timeline in about 11 s. */
  const QUICK = 0.2;
  const RELAY_TIMELINE: [number, RelayStatus['state']][] = [
    [0, 'depositing'],
    [5_000, 'waiting-bucket'],
    [20_000, 'waiting-delay'],
    [35_000, 'withdrawing'],
    [45_000, 'unwrapping'],
    [55_000, 'done'],
  ];
  /** One relay deposit of an account transfer: quicker than a private send (the sheet was already shown). */
  const DEPOSIT_STEPS: [Step, number, string?][] = [['encrypting', 1200, 'Hiding the amount'], ['signing', 200], ['sending', 300], ['confirming', 700]];
  const WEI = 10n ** 12n;
  const sub = (index: number) => {
    subWalletsReady();
    const w = subWallets.find((s) => s.index === index);
    if (!w) throw new Error(`No account ${index}`);
    return w;
  };
  /** What an account holds of `asset` (BNB: its native BNB). */
  const heldOf = (w: SubWallet, asset: AssetSymbol) => (asset === 'BNB' ? w.gas / WEI : (w.balances.find((b) => b.asset === asset)?.amount ?? 0n));
  /** Adds `delta` of `asset` to account `w` (BNB: to its native BNB); throws below zero. */
  function credit(w: SubWallet, asset: AssetSymbol, delta: bigint) {
    if (asset === 'BNB') {
      const next = w.gas + delta * WEI;
      if (next < 0n) throw new Error(`"${w.label}" doesn't hold enough BNB`);
      w.gas = next;
      return;
    }
    let bal = w.balances.find((b) => b.asset === asset);
    const next = (bal?.amount ?? 0n) + delta;
    if (next < 0n) throw new Error(`"${w.label}" doesn't hold enough ${asset}`);
    if (!bal) w.balances.push((bal = { asset, amount: 0n, usd: 0 }));
    bal.amount = next;
    bal.usd = usd(asset, next);
  }
  /** An account as list() and balancesOf() return it: USDC always, every other asset above 0, BNB from its native BNB, valued. */
  function view(w: SubWallet): SubWallet {
    const out: Balance[] = [];
    for (const a of Object.keys(ASSETS) as AssetSymbol[]) {
      const amount = heldOf(w, a);
      if (a === 'USDC' || amount > 0n) out.push({ asset: a, amount, usd: usd(a, amount) });
    }
    const { apps: _apps, ...rest } = w;
    return withTotal({ ...rest, apps: appsOf(w), balances: out });
  }
  /**
   * Starts the demo relay timeline of a ticket: `land` runs once at done, polled or not. With `o.withdraw` (a move
   * back): it runs at 'withdrawing' and the funds land only once it paid (else the transfer is held there).
   */
  function track(ticket: RelayTicket, scale: number, land: () => void, o: { withdraw?: () => Promise<boolean> } = {}) {
    let landed = false;
    const once = () => {
      if (!landed) (landed = true), land();
    };
    // e2e (autolock.spec.ts) stretches the demo relay's timeline so a transfer is still moving when it checks.
    scale *= Number((globalThis as { localStorage?: { getItem(k: string): string | null } }).localStorage?.getItem('snap-demo-relay-scale')) || 1;
    relayStates.set(ticket.id, { started: Date.now(), scale, credit: once });
    if (!o.withdraw) {
      setTimeout(once, 55_000 * speed * scale);
      return;
    }
    const withdraw = o.withdraw;
    setTimeout(() => void withdraw().then((paid) => paid && setTimeout(once, 20_000 * speed * scale)), 35_000 * speed * scale);
  }
  /**
   * A payout into account `w`: the amount less the relay's fee (BNB as native BNB), as live: the relays' first-payout
   * gas gift is off (gasAllowance 0 on every relay since 2026-12-23). Demo accounts hold BNB only when BNB is what they
   * were sent, or the BNB they were seeded with (the demo sponsor pays their network fees).
   */
  function payout(w: SubWallet, asset: AssetSymbol, amount: bigint) {
    const fee = relayFee(asset);
    credit(w, asset, amount > fee ? amount - fee : 0n);
  }
  /** The demo relay's fee for `asset`: the deployed one (relays-97.json, about $1), as live reads relayFee. */
  const relayFee = (asset: AssetSymbol) => relayOf(asset)?.fee ?? 0n;
  /** As live (relay.ts relayTerms with the gas gift off): the fee plus one unit. */
  const relayLeast = (asset: AssetSymbol) => relayFee(asset) + 1n;
  /** As live fundProblem: an amount the relay would keep whole. */
  const tooLittle = (asset: AssetSymbol, amount: bigint) =>
    amount < relayLeast(asset) ? `More than ${plainAmount(asset, relayFee(asset))} ${asset}: the relay takes a ${plainAmount(asset, relayFee(asset))} ${asset} fee` : undefined;

  // ---------------------------------------------------------------- the demo sponsor (live: live/sponsor.ts)
  /**
   * Who pays account `i`'s next batch, as live decides it: 0.02 USDC from the account when it keeps 0.04 after the
   * action (or, `canLeave`, when the action moves its USDC at Max and leaves the cap behind); else 0.0001 BNB from the
   * account's own BNB; else $0.02 from the gas account (autoGas on and 0.04 in it); else NoFeePayerError.
   */
  function sponsorFee(i: number, spends: readonly { asset: AssetSymbol; amount: bigint }[], estimate: boolean, o: { canLeave?: boolean } = {}): NetworkFee {
    const w = sub(i);
    const spentOf = (a: AssetSymbol) => spends.filter((x) => x.asset === a).reduce((t, x) => t + x.amount, 0n);
    const usdc = heldOf(w, 'USDC');
    const nativeLeft = w.gas - spentOf('BNB') * WEI;
    const make = (f: Pick<NetworkFee, 'payer' | 'token' | 'amount' | 'max' | 'usd'>) => networkFee({ ...f, estimate, gas: SPONSOR_GAS, transactions: 1 }, w.label);
    const inUsdc = { payer: 'account' as const, token: 'USDC' as const, amount: SPONSOR_FEE, max: SPONSOR_MAX, usd: 0.02 };
    if (usdc - spentOf('USDC') >= SPONSOR_MAX) return make(inUsdc);
    if (o.canLeave && spentOf('USDC') > 0n && usdc >= SPONSOR_MAX) return make(inUsdc);
    // Its own BNB before the gas account: paying for itself keeps the account unlinked from the main account.
    const bnbUsd = (Number(SPONSOR_BNB_WEI) / 1e18) * priceOf('BNB');
    if (nativeLeft >= 2n * SPONSOR_BNB_WEI || (o.canLeave && spentOf('BNB') > 0n && w.gas >= 2n * SPONSOR_BNB_WEI)) {
      return make({ payer: 'account-bnb', amount: SPONSOR_BNB_WEI, max: 2n * SPONSOR_BNB_WEI, usd: bnbUsd });
    }
    if (autoGas?.() && gasBalance >= SPONSOR_MAX) return make({ payer: 'gas-account', amount: SPONSOR_FEE, max: SPONSOR_MAX, usd: 0.02 });
    throw new NoFeePayerError(w.label, noFeePayerText(w.label, { autoGas: !!autoGas?.(), station: GAS_INFO.enabled }));
  }
  /** Takes a batch's fee from whoever pays it. */
  function chargeFee(i: number, fee: NetworkFee) {
    const w = sub(i);
    if (fee.payer === 'account') credit(w, 'USDC', -fee.amount);
    else if (fee.payer === 'account-bnb') {
      if (w.gas < fee.amount) throw new Error(`"${w.label}" has too little BNB for the network fee`);
      w.gas -= fee.amount;
    } else if (fee.payer === 'gas-account') {
      if (gasBalance < fee.amount) throw new GasAccountEmptyError();
      gasBalance -= fee.amount;
      gasHistory.unshift({ at: Date.now(), kind: 'sponsor', amount: fee.amount, usd: Number(fee.amount) / 1e6, to: w.address, hash: fakeHash() });
    }
  }
  const sponsor: MockSponsor = { fee: sponsorFee, charge: chargeFee };
  /**
   * One batch from account `index`, as live's sendCalls: the payer known first (NoFeePayerError, nothing asked), ONE
   * sheet with the demo fee (estimate, then the "quote" 300 ms later), the progress once, the fee taken.
   */
  async function accountBatch(index: number, calls: ContractCall[], spends: { asset: AssetSymbol; amount: bigint }[], opts: ActionOptions | undefined, extra?: { later?: string[]; canLeave?: boolean }, steps = PLAIN_STEPS) {
    const fee = sponsorFee(index, spends, true, { canLeave: extra?.canLeave });
    const final = sponsorFee(index, spends, false, { canLeave: extra?.canLeave });
    const later = sleep(300).then(() => final, () => undefined);
    await gate.batch(session().subWallet(index), calls, opts, { networkFee: fee, networkFeeLater: later, ...(extra?.later ? { later: extra.later } : {}) });
    // The fee is taken as the transaction goes out (as live: the sponsor's batch pays it on-chain), not after the
    // progress ends; once sent, a cancel no longer stops it.
    let charged = false;
    for (const [step, ms, detail] of steps) {
      if (step === 'sending' && !charged) {
        chargeFee(index, final);
        charged = true;
      }
      opts?.onProgress?.({ step, detail: step === 'sending' ? 'SNAP! is sending it and paying the BNB' : detail });
      await sleep(ms, charged ? undefined : opts?.signal);
    }
    if (!charged) chargeFee(index, final);
    return { hash: fakeHash(), fee: final };
  }
  async function fundWith(index: number, asset: AssetSymbol, amount: bigint, scale: number, opts?: ActionOptions): Promise<RelayTicket> {
    const w = sub(index);
    const little = tooLittle(asset, amount);
    if (little) throw new Error(little);
    checkSpend(asset, amount);
    const g = await mainGasFor(['setOperator', 'relayDeposit'], opts, {
      title: `Add ${fmt(amount)} ${asset}`,
      own: [{ label: `Deposit ${asset} into the relay`, functionName: 'deposit', contract: relayFor(asset) }],
      spendUsdc: asset === 'USDC' ? amount : 0n,
      nothing: 'Nothing was sent to the relay.',
    });
    await ask(main(), [{ address: relayFor(asset), abi: snapRelayAbi, functionName: 'deposit', args: [PH, PH, '0x'] }], g.opts, relayLater('to-sub-wallet', { assets: [asset] }), g.extra);
    await g.prepare();
    await payMainFee('relayDeposit', g.plan, g.opts);
    spend(asset, amount);
    const r = await tx(opts);
    const ticket: RelayTicket = { id: r.hash, direction: 'to-sub-wallet', subWallet: index, asset, amount, createdAt: Date.now() };
    transfers.unshift(ticket);
    track(ticket, scale, () => payout(w, asset, amount));
    log({ kind: 'relay', asset, amount, description: `Funding "${w.label}" through the relay` }, r.hash);
    return ticket;
  }
  /** The demo relay takes the deployed relay fee and pays the rest out, as live. */
  async function planFunding(index: number, asset: AssetSymbol, need: bigint): Promise<FundingPlan> {
    await sleep(150);
    const have = heldOf(sub(index), asset);
    const shortfall = need > have ? need - have : 0n;
    const fee = relayFee(asset);
    return { asset, have, need, shortfall, deposit: fundingDeposit(asset, shortfall, fee, relayLeast(asset)), fee };
  }
  /** The demo's quote: the deployed relay fee, at least the fee plus one unit (as live), the private balance as it is now. */
  function quote(index: number, items: readonly FundItem[]): FundQuote[] {
    sub(index);
    const spent = new Map<AssetSymbol, bigint>();
    return items.map(({ asset, amount }) => {
      const available = privateBal[asset] ?? 0n;
      const total = (spent.get(asset) ?? 0n) + (amount > 0n ? amount : 0n);
      spent.set(asset, total);
      const fee = relayFee(asset);
      const q: FundQuote = { asset, amount, fee, receive: amount > fee ? amount - fee : 0n, least: relayLeast(asset), bringsGas: false, available, at: Date.now() };
      const problem = !relayOf(asset)
        ? `${asset} can't move privately yet`
        : amount <= 0n
          ? 'Enter an amount above zero'
          : tooLittle(asset, amount) ?? (total > available
            ? `More than your private ${asset} (${plainAmount(asset, available)})`
            : undefined);
      return problem ? { ...q, problem } : q;
    });
  }
  /** What returning `item` from account `w` moves: all of it when no amount (the demo sponsor pays the fee). */
  function returnAmount(w: SubWallet, item: ReturnItem): bigint {
    if (item.private) throw new Error(`This account holds no private ${item.asset}`);
    const held = heldOf(w, item.asset);
    if (item.amount !== undefined && item.amount <= 0n) throw new Error('Enter an amount above zero');
    const amount = item.amount ?? held;
    if (held === 0n) throw new Error(`This account holds no ${item.asset}`);
    if (amount === 0n) throw new Error(`This account holds too little ${item.asset} to move`);
    if (amount > held) throw new Error(`This account holds ${plainAmount(item.asset, held)} ${item.asset} it can move`);
    return amount;
  }
  /**
   * Every item's amount and the batch's fee: an item moved at Max whose token pays the fee leaves exactly that fee
   * behind (what the demo sponsor charges; live re-quotes the real batch and leaves that + 2%, relay.ts). Throws
   * NoFeePayerError when no one can pay, and an error with `dust` (the item's index) when what it holds is about what
   * moving it costs (the same words as live).
   */
  function returnPlan(w: SubWallet, items: readonly ReturnItem[], estimate: boolean) {
    const amounts = items.map((x) => returnAmount(w, x));
    const spends = () => items.map((x, i) => ({ asset: x.asset, amount: amounts[i]! }));
    let fee = sponsorFee(w.index, spends(), estimate, { canLeave: true });
    const leaveIn = fee.payer === 'account' ? 'USDC' : fee.payer === 'account-bnb' ? 'BNB' : undefined;
    const k = items.findIndex((x) => x.asset === leaveIn && x.amount === undefined);
    // Only the fee it will be charged, in the token's confidential units (rounded up): nothing is left over (live
    // re-quotes the real batch and leaves that fee + 2%, relay.ts).
    const keep = leaveIn === 'BNB' ? (fee.amount + WEI - 1n) / WEI : fee.amount;
    if (leaveIn && k >= 0 && heldOf(w, leaveIn) - spends().filter((x) => x.asset === leaveIn).reduce((t, x) => t + x.amount, 0n) < keep) {
      if (amounts[k]! <= keep) {
        const cost = leaveIn === 'BNB' ? `${Number(fee.amount) / 1e18} BNB` : `${plainAmount('USDC', fee.amount)} USDC`;
        throw Object.assign(new Error(`${w.label} holds ${plainAmount(leaveIn, amounts[k]!)} ${leaveIn}, about what moving it costs (network fee about ${cost})`), { dust: k });
      }
      amounts[k] = amounts[k]! - keep;
      fee = sponsorFee(w.index, spends(), estimate, { canLeave: true });
    }
    return { amounts, fee };
  }
  /** The calls returning `asset` makes from the account (as live: one batch, in this order). */
  function returnCalls(account: Address, asset: AssetSymbol, amount: bigint): ContractCall[] {
    const a = assetOf(asset);
    const raw = amount * rateOf(asset);
    const relay = relayFor(asset);
    return [
      ...(asset === 'BNB' ? [{ address: a.underlying, abi: wbnbAbi, functionName: 'deposit', value: raw }] : []),
      { address: a.underlying, abi: erc20Abi, functionName: 'approve', args: [a.confidential, raw] },
      { address: a.confidential, abi: confidentialAssetAbi, functionName: 'wrap', args: [account, raw] },
      { address: a.confidential, abi: confidentialAssetAbi, functionName: 'setOperator', args: [relay, Math.floor(Date.now() / 1000) + 365 * 86_400] },
      { address: relay, abi: snapRelayAbi, functionName: 'deposit', args: [PH, PH, '0x'] },
    ];
  }
  /**
   * Starts the timeline of one return deposit already sent. At 'withdrawing' the main account pays its withdrawal's fee
   * (as live: what the move back's sheet confirmed, laterOf); the private balance gets it at done. A fee nothing can pay
   * holds it (RelayStatus.blocked) until retryWithdrawals.
   */
  function returnTicket(w: SubWallet, asset: AssetSymbol, amount: bigint, scale: number, hash: Hex, batch: string) {
    credit(w, asset, -amount);
    const ticket: RelayTicket = { id: `${hash}-${asset}`, hash, batch, direction: 'to-main', subWallet: w.index, asset, amount, createdAt: Date.now() };
    transfers.unshift(ticket);
    track(ticket, scale, () => (privateBal[asset] = (privateBal[asset] ?? 0n) + amount), { withdraw: () => withdrawFee(ticket) });
    log({ kind: 'relay', asset, amount, description: `Moving ${fmt(amount)} ${asset} from "${w.label}" to the private balance` }, hash);
    return ticket;
  }

  /** Move backs: what each batch's sheet confirmed for the main account's withdrawals, and whether its top-up ran. */
  const laterOf = new Map<string, { confirmed?: LaterGas; claimed: boolean }>();
  /** Withdrawals held for their network fee (by ticket id), and those whose fee was paid. */
  const blockedOf = new Map<string, { reason: string; action: 'top-up' | 'retry' }>();
  const withdrawn = new Set<string>();
  const plainWords = (e: unknown) => {
    const t = (e instanceof Error ? e.message : String(e)).replace(/\s*Nothing was (sent|withdrawn)[^.]*\.?/g, '').trim();
    return t.endsWith('.') ? t.slice(0, -1) : t;
  };

  /**
   * The main account's fee for withdrawing ticket `t` (as live MainGas.runLater): its BNB, a drip, or the top-up the move
   * back's sheet confirmed (once per batch, at most its amount); without `opts` no sheet. False (held) when it can't.
   */
  async function withdrawFee(t: RelayTicket, opts?: ActionOptions): Promise<boolean> {
    try {
      const title = `Finish moving ${fmt(t.amount)} ${t.asset} into your private balance`;
      const step: PlannedSignature = { label: 'Withdraw', functionName: 'withdraw', contract: relayFor(t.asset) };
      let o: ActionOptions = opts ?? { intent: { title, preConfirmed: true, steps: [{ ...DRIP_STEP, optional: true, repeat: 2 }, step] } };
      const plan = planMain(['relayWithdraw']);
      const later = t.batch ? laterOf.get(t.batch) : undefined;
      // As live (gas.ts laterStep): only what the move back's sheet confirmed, else held for the user.
      if (!opts && laterStep(plan, later?.confirmed).kind === 'topup' && plan.kind === 'topup-first') {
        if (later!.claimed) throw new LaterGasError(TOPUP_USED);
        later!.claimed = true;
        o = { intent: { title, preConfirmed: true, steps: [...(plan.advance ? [ADVANCE_STEP] : []), gasTopUpStep(plan.usdc), { ...DRIP_STEP, optional: true, repeat: 2 }, step] } };
        const r = await gas.topUp(plan.usdc, plan.advance ? withAdvance(markPlanned(o), plan.advanceWei) : markPlanned(o));
        if (!r.credited) throw new Error("The gas account top-up hasn't been credited yet");
      }
      await payMainFee('relayWithdraw', plan.kind === 'none' ? undefined : plan, o);
      withdrawn.add(t.id);
      blockedOf.delete(t.id);
      return true;
    } catch (error) {
      if (opts && error instanceof Error && error.name === 'UserRejectedError') throw error;
      blockedOf.set(t.id, { reason: plainWords(error), action: 'top-up' });
      return false;
    }
  }
  const subWalletsApi: SubWalletsApi = {
    async list() {
      subWalletsReady();
      await sleep(400);
      return subWallets.map(view);
    },
    async balancesOf(index) {
      const w = sub(index);
      await sleep(150);
      return view(w);
    },
    async create(label, protocol) {
      const name = accountName(label);
      subWalletsReady();
      await sleep(150);
      const index = subWallets.length;
      const w: SubWallet = { index, address: session().subWallet(index).address, label: name, ...(protocol ? { protocol } : {}), apps: [], createdAt: Date.now(), balances: [], gas: 0n };
      subWallets.push(w);
      return view(w);
    },
    async rename(index, label) {
      sub(index).label = accountName(label);
    },
    async setApp(index, protocol) {
      const w = sub(index);
      if (protocol) w.protocol = protocol;
      else delete w.protocol;
      delete w.recovered;
    },
    async quoteFund(index, items) {
      await sleep(150);
      return quote(index, items);
    },
    async fundMany(index, items, opts) {
      const w = sub(index);
      if (!items.length) throw new Error('Add at least one token');
      const problem = firstProblem(quote(index, items));
      if (problem) throw new Error(problem);
      const intent = opts?.intent ?? defaultFundIntent(w.label, items);
      // The network fee is planned before the sheet (as live): nothing can pay refuses here; a top-up first joins it.
      const g = await mainGasFor(items.flatMap(() => ['setOperator', 'relayDeposit'] as const), { ...opts, intent }, {
        title: intent.title,
        own: intent.steps ?? [],
        spendUsdc: items.reduce((t, x) => t + (x.asset === 'USDC' ? x.amount : 0n), 0n),
        nothing: 'Nothing was sent to the relay.',
      });
      const o = { ...g.opts, intent: g.opts?.intent ?? intent };
      // ONE sheet: the first deposit asks with the whole plan, the others are planned steps of it.
      await ask(main(), items.map((x) => ({ address: relayFor(x.asset), abi: snapRelayAbi, functionName: 'deposit', args: [PH, PH, '0x'] })), o, relayLater('to-sub-wallet', { assets: items.map((x) => x.asset) }), g.extra);
      await g.prepare({
        ...o,
        onProgress: (p) => {
          o.onProgress?.(p);
          items.forEach((_x, i) => opts?.onItemProgress?.(i, p));
        },
      });
      const batch = newBatch();
      return runMany(items, batch, o, async ({ asset, amount }, _i, io) => {
        await payMainFee('relayDeposit', g.plan, io);
        spend(asset, amount);
        const r = await tx(io, DEPOSIT_STEPS);
        const ticket: RelayTicket = { id: r.hash, batch, direction: 'to-sub-wallet', subWallet: index, asset, amount, createdAt: Date.now() };
        transfers.unshift(ticket);
        track(ticket, QUICK, () => payout(w, asset, amount));
        log({ kind: 'relay', asset, amount, description: `Adding ${fmt(amount)} ${asset} to "${w.label}" through the relay` }, r.hash);
        io.onProgress?.({ step: 'waiting-relay', detail: 'Waiting for the batch to fill and a random delay' });
        return ticket;
      });
    },
    async returnMany(index, items, opts) {
      const w = sub(index);
      if (!items.length) throw new Error('Add at least one token');
      for (const x of items) relayFor(x.asset);
      // The payer is known before the sheet: with none, nothing is asked or sent.
      const { amounts } = returnPlan(w, items, true);
      const intent = opts?.intent ?? defaultReturnIntent(w.label, items);
      const o = { ...opts, intent };
      const account = session().subWallet(index);
      // ONE sheet and ONE transaction for every token (as live: atomic, one hash for all the tickets).
      const calls = items.flatMap((x, i) => returnCalls(account.address, x.asset, amounts[i]!));
      const spends = items.map((x, i) => ({ asset: x.asset, amount: amounts[i]! }));
      // The main account's later withdrawals (one per token), planned for the same sheet as live (MainGas.later).
      const laterPlan = planMain(items.map(() => 'relayWithdraw' as const));
      const later = [...relayLater('to-main', { gasSaid: true }), ...laterGasLines(laterPlan, items.length, BNB_USD)];
      const r = await accountBatch(index, calls, spends, o, { later, canLeave: true }, DEPOSIT_STEPS);
      const batch = newBatch();
      laterOf.set(batch, { confirmed: laterGasOf(laterPlan, items.length), claimed: false });
      const tickets = items.map((x, i) => returnTicket(w, x.asset, amounts[i]!, QUICK, r.hash, batch));
      for (const [i] of items.entries()) opts?.onItemProgress?.(i, { step: 'waiting-relay', detail: 'Waiting for the batch to fill and a random delay' });
      return { batch, tickets, failed: [] };
    },
    async quoteReturn(index, items) {
      const w = sub(index);
      await sleep(100);
      const out = items.map((x) => {
        try {
          return { asset: x.asset, amount: returnAmount(w, x) };
        } catch (error) {
          return { asset: x.asset, amount: 0n, problem: (error as Error).message };
        }
      });
      if (out.some((x) => x.problem)) return { items: out, networkFee: null };
      try {
        const { amounts, fee } = returnPlan(w, items, true);
        return { items: out.map((x, i) => ({ ...x, amount: amounts[i]! })), networkFee: fee };
      } catch (error) {
        // Dust: that item says so (never "holds nothing to move" when it holds something).
        const dust = (error as { dust?: number }).dust;
        if (dust !== undefined) return { items: out.map((x, i) => (i === dust ? { ...x, amount: 0n, problem: (error as Error).message } : x)), networkFee: null };
        // No one can pay (NoFeePayerError) or another problem: the form shows the items, with no fee line.
        return { items: out, networkFee: null };
      }
    },
    async privateHeld(index) {
      sub(index);
      await sleep(100);
      return [];
    },
    fund: (index, asset, amount, opts) => fundWith(index, asset, amount, 1, opts),
    fundAndWait: (index, asset, amount, opts) =>
      fundAndWaitWith({ ...subWalletsApi, fund: (i, a, x, o) => fundWith(i, a, x, QUICK, o) }, sleep, 1_000, index, asset, amount, opts),
    async acceptSmallCrowd() {},
    async retryWithdrawals(list, opts) {
      const held = list.filter((t) => blockedOf.has(t.id));
      if (held.length) {
        // As live: the user asked, so the fee is planned in its own sheet (a top-up first when the gas account is short).
        const steps = held.map((t): PlannedSignature => ({ label: 'Withdraw', functionName: 'withdraw', contract: relayFor(t.asset) }));
        const title = held.length === 1 ? `Finish moving ${fmt(held[0]!.amount)} ${held[0]!.asset} into your private balance` : `Finish moving ${held.length} transfers into your private balance`;
        const g = await mainGasFor(held.map(() => 'relayWithdraw' as const), { ...opts, intent: opts?.intent ?? { title, steps, rows: [{ label: 'To', value: 'Your private balance' }] } }, { title, own: steps, nothing: 'Nothing was withdrawn: the funds are safe in the relay.' });
        await ask(main(), held.map((t) => ({ address: relayFor(t.asset), abi: snapRelayAbi, functionName: 'withdraw', args: [0n, PH, '0x', false] })), g.opts, undefined, g.extra);
        await g.prepare();
        for (const t of held) {
          const s = relayStates.get(t.id);
          if (!s) continue;
          if (await withdrawFee(t, markPlanned(g.opts))) setTimeout(s.credit, 3_000 * speed);
        }
      }
      return Promise.all(list.map((t) => subWalletsApi.relayStatus(t)));
    },
    async returnFunds(index, asset, opts) {
      const w = sub(index);
      if (heldOf(w, asset) <= 0n) throw new Error(`"${w.label}" holds no ${asset}`);
      return (await subWalletsApi.returnMany(index, [{ asset }], opts)).tickets[0]!;
    },
    async relayStatus(ticket) {
      await sleep(150);
      const s = relayStates.get(ticket.id);
      if (!s) return { state: 'failed' };
      const elapsed = (Date.now() - s.started) / Math.max(speed * s.scale, 1e-6);
      let state: RelayStatus['state'] = 'depositing';
      for (const [at, st] of RELAY_TIMELINE) if (elapsed >= at) state = st;
      const held = blockedOf.get(ticket.id);
      if (held) return { state: 'withdrawing', detail: `Not withdrawn yet: ${held.reason}`, blocked: held };
      // A move back is done only once the main account's withdrawal went out.
      if (ticket.direction === 'to-main' && ticket.subWallet !== undefined && !withdrawn.has(ticket.id) && elapsed >= 35_000) state = 'withdrawing';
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
      const call: ContractCall = confidential
        ? { address: token, abi: confidentialAssetAbi, functionName: 'setOperator', args: [spender, 0] }
        : { address: token, abi: erc20Abi, functionName: 'approve', args: [spender, 0n] };
      const { hash } = await accountBatch(index, [call], [], opts);
      return { hash };
    },
  };

  // ---------------------------------------------------------------- portfolio
  const allPositions = () => [...positions].sort((a, b) => b.risk - a.risk);
  const portfolio: PortfolioApi = {
    async summary() {
      subWalletsReady();
      await sleep(600);
      const privateUsd = (Object.keys(privateBal) as AssetSymbol[]).reduce((t, a) => t + usd(a, privateBal[a] ?? 0n), 0);
      const subWalletsUsd = subWallets.reduce((t, w) => t + (view(w).totalUsd ?? 0), 0);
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
    // An account's BNB is its native BNB (gas), as live reads it.
    balance: (i, asset) => (i === MAIN_ACCOUNT ? (publicBal[asset] ?? 0n) : heldOf(sub(i), asset)),
    adjust(i, asset, delta) {
      if (i === MAIN_ACCOUNT) {
        const next = (publicBal[asset] ?? 0n) + delta;
        if (next < 0n) throw new Error(`Your main account doesn't hold enough public ${asset}`);
        publicBal[asset] = next;
        return;
      }
      credit(sub(i), asset, delta);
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
  const GAS_INFO = { enabled: true, station: STATION, feeBps: 200, minTopUp: unit(1), maxDripWei: 10_000_000_000_000_000n, bnbUsd: BNB_USD, maxAdvanceWei: DEFAULT_MAX_ADVANCE_WEI, gasPriceWei: MOCK_GAS_PRICE };
  /** The station's own transfer: 21,000 gas at 2 gwei. */
  const DRIP_GAS_WEI = 21_000n * 2_000_000_000n;
  let gasBalance = scenario === 'default' ? unit(2.4) : 0n;
  /** What an advance left owing (micro-USD): the next top-up pays it first. */
  let gasDebt = 0n;
  const gasHistory: GasHistoryItem[] = scenario === 'default'
    ? [
        { at: now - 4 * DAY, kind: 'topup', amount: unit(3), usd: 3, hash: fakeHash() },
        { at: now - 2 * DAY, kind: 'drip', amount: unit(0.6), usd: 0.6, hash: fakeHash() },
      ]
    : [];

  // ---------------------------------------------------------------- the main account's gas (as live: no EIP-7702)

  /** The plan for `calls` from the main account (gas.ts planMainGasFrom), from the demo's state. */
  function planMain(calls: readonly MainGasCall[], o: { value?: bigint; spendUsdc?: bigint; forTopUp?: boolean } = {}): MainGasPlan {
    const feeWei = calls.reduce((t, c) => t + MAIN_GAS_UNITS[c], 0n) * MOCK_GAS_PRICE;
    const value = o.value ?? 0n;
    return planMainGasFrom({
      wantWei: value + (feeWei * MAIN_GAS_MARGIN.num) / MAIN_GAS_MARGIN.den,
      minWei: value + feeWei,
      feeWei,
      balance: ledger.gas(MAIN_ACCOUNT),
      gasPriceWei: MOCK_GAS_PRICE,
      autoGas: autoGas ? autoGas() : true,
      info: GAS_INFO,
      gasAccount: { balance: gasBalance, debt: gasDebt },
      privateUsdc: privateBal.USDC ?? 0n,
      spendUsdc: o.spendUsdc,
      forTopUp: o.forTopUp,
    });
  }

  /** As live's MainGas.plan: throws NoMainGasError before any sheet; the gas steps join the action's intent. */
  async function mainGasFor(
    calls: readonly MainGasCall[],
    opts: ActionOptions | undefined,
    o: { title: string; own: PlannedSignature[]; value?: bigint; spendUsdc?: bigint; nothing?: string },
  ): Promise<{ opts: ActionOptions | undefined; extra?: Partial<Draft>; plan?: MainGasPlan; prepare: (after?: ActionOptions) => Promise<void> }> {
    if (gasPlanned(opts)) return { opts, prepare: async () => {} };
    await sleep(100);
    const plan = planMain(calls, o);
    if (plan.kind === 'none') throw new NoMainGasError(plan.reason);
    const { intent, extra } = withMainGas(opts?.intent, plan, { title: o.title, own: o.own });
    const planned = markPlanned(intent === opts?.intent ? opts : { ...opts, intent });
    return {
      opts: planned,
      extra,
      plan,
      prepare: async (after) => {
        if (plan.kind !== 'topup-first') return;
        const amount = `${fmt(plan.usdc)} USDC`;
        const run = after ?? planned;
        const step = (p: { step: Step; detail?: string }) => run.onProgress?.(p.step === 'sending' ? { step: 'signing', detail: p.detail ?? 'Topping up your gas account' } : { ...p, detail: p.detail ?? 'Topping up your gas account' });
        try {
          const r = await gas.topUp(plan.usdc, plan.advance ? withAdvance({ ...run, onProgress: step }, plan.advanceWei) : { ...run, onProgress: step });
          if (!r.credited) throw new MainGasError(`Your gas account top-up of ${amount} went out, but the gas station hasn't credited it yet. ${o.nothing ?? 'Nothing was sent.'} Try again in a minute.`);
        } catch (error) {
          if (error instanceof MainGasError || (error instanceof Error && error.name === 'UserRejectedError')) throw error;
          const why = error instanceof Error ? error.message : String(error);
          throw new MainGasError(`Couldn't top up your gas account for the network fee: ${why}. ${o.nothing ?? 'Nothing was sent.'}`);
        }
      },
    };
  }

  /**
   * One main-account transaction's fee, when its plan isn't 'own' (or it is an advanced top-up): the BNB comes first (a
   * drip, or the advance), then the fee is spent from it. 'own' plans keep the demo's BNB as it was.
   */
  async function payMainFee(call: MainGasCall, plan: MainGasPlan | undefined, opts: ActionOptions | undefined) {
    const advanceIt = viaAdvance(opts);
    if (!advanceIt && (!plan || plan.kind === 'own')) return;
    const fee = MAIN_GAS_UNITS[call] * MOCK_GAS_PRICE;
    const have = ledger.gas(MAIN_ACCOUNT);
    if (shortOf(have, fee)) {
      const onProgress = (p: { step: Step; detail?: string }) => opts?.onProgress?.(p.step === 'sending' ? { ...p, step: 'signing' } : p);
      try {
        // As live: the plan's advance covers what follows the top-up too; a drip brings 1.25x this fee, no more.
        const planned = advanceWant(opts);
        if (advanceIt) await advance(planned !== undefined && planned > dripTarget(fee) ? planned : dripTarget(fee), { intent: opts?.intent, onProgress, signal: opts?.signal });
        else await gas.ensureGas({ kind: 'main' }, dripTarget(fee), { ...followUp('Network fee from your gas account', DRIP_STEP), onProgress, signal: opts?.signal });
      } catch (error) {
        if (have >= fee) return;
        if (error instanceof Error && error.name === 'UserRejectedError') throw error;
        const why = error instanceof Error ? error.message : String(error);
        throw new MainGasError(`${advanceIt ? "The gas station couldn't advance the BNB for the network fee" : "The network fee couldn't be paid from your gas account"}: ${why}. Nothing was sent.`);
      }
    }
    ledger.spendGas(MAIN_ACCOUNT, fee);
  }

  /** The demo advance (live: POST /gas/advance): one at a time, at most maxAdvanceWei, booked as debt. */
  async function advance(wantWei: bigint, opts?: ActionOptions): Promise<{ hash: Hex; amount: bigint; debt: bigint }> {
    if (gasDebt > 0n) throw new Error("The gas station's last advance to this wallet isn't repaid yet: add BNB to your main account");
    const want = wantWei > GAS_INFO.maxAdvanceWei ? GAS_INFO.maxAdvanceWei : wantWei;
    const m = main();
    const typed = gasAdvanceTyped({ main: m.address, wantWei: want, nonce: dripNonce(), deadline: BigInt(Math.floor(Date.now() / 1000) + 600) });
    await gate.typedData(m, typed, advanceOptions(opts, want));
    opts?.onProgress?.({ step: 'signing', detail: 'The gas station is advancing the BNB for the network fee' });
    await sleep(800, opts?.signal);
    const cost = weiToMicroUsd(want + DRIP_GAS_WEI, BNB_USD) * BigInt(10_000 + GAS_INFO.feeBps) / 10_000n + 1n;
    ledger.addGas(MAIN_ACCOUNT, want);
    const fromBalance = gasBalance < cost ? gasBalance : cost;
    gasBalance -= fromBalance;
    gasDebt += cost - fromBalance;
    const hash = fakeHash();
    gasHistory.unshift({ at: Date.now(), kind: 'advance', amount: cost, usd: Number(cost) / 1e6, to: m.address, sentWei: want, hash });
    return { hash, amount: want, debt: gasDebt };
  }
  const gasRefAddress = (ref: AccountRef): Address => {
    if (ref.kind === 'main') return main().address;
    if (ref.kind === 'subWallet') return sub(ref.index).address;
    throw new Error('The demo gas station only serves the main account and its accounts');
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
      return { balance: gasBalance, balanceUsd: Number(gasBalance) / 1e6, history, pending: 0, ...(gasDebt > 0n ? { debt: gasDebt } : {}) };
    },
    async topUp(amount, opts) {
      if (amount < GAS_INFO.minTopUp) throw new Error(`Top up at least ${fmt(GAS_INFO.minTopUp)} USDC`);
      checkSpend('USDC', amount);
      // The top-up's own fee, planned before its sheet (as live): an advance when the main account has no BNB.
      let o: ActionOptions = { ...opts };
      let plan: MainGasPlan | undefined;
      if (!gasPlanned(opts)) {
        plan = planMain(['confidentialTransfer'], { forTopUp: true });
        if (plan.kind === 'none') throw new NoMainGasError(plan.reason);
        o = { ...o, intent: opts?.intent ?? topUpIntent(amount, STATION, { advance: plan.kind === 'topup-first', drip: plan.kind === 'drip' }) };
        if (plan.kind === 'topup-first') o = withAdvance(o, plan.advanceWei);
      }
      o = markPlanned(o);
      await ask(main(), [{ address: assetOf('USDC').confidential, abi: transferAbi, functionName: 'confidentialTransfer', args: [STATION, PH, '0x'] }], o);
      await payMainFee('confidentialTransfer', plan, o);
      spend('USDC', amount);
      const r = await tx(o);
      // An advance is repaid first, the rest is credit.
      const repaid = gasDebt < amount ? gasDebt : amount;
      gasDebt -= repaid;
      gasBalance += amount - repaid;
      gasHistory.unshift({ at: Date.now(), kind: 'topup', amount, usd: Number(amount) / 1e6, ...(repaid > 0n ? { repaid } : {}), hash: r.hash });
      log({ kind: 'gas', counterparty: STATION, outgoing: true, asset: 'USDC', amount, description: 'Gas account top-up' }, r.hash);
      return { ...r, credited: true, amount, ...(repaid > 0n ? { repaid } : {}), balanceUsd: Number(gasBalance) / 1e6 };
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

  const sponsorApi: SponsorApi = {
    async info() {
      await sleep(100);
      return {
        enabled: true,
        sponsor: STATION,
        code: BUNDLED_SUB_ACCOUNT,
        maxGas: 6_000_000n,
        maxCalls: 16,
        feeBps: 200,
        gasPriceWei: MOCK_GAS_PRICE,
        feeTokens: [
          { symbol: 'USDC', address: getAddress(ASSETS.USDC!.underlying), decimals: 6, perMillionGas: SPONSOR_FEE * 1_000_000n / SPONSOR_GAS },
          { symbol: 'WBNB', address: getAddress(ASSETS.BNB!.underlying), decimals: 18, perMillionGas: SPONSOR_BNB_WEI * 1_000_000n / SPONSOR_GAS },
        ],
        gasAccountPerMillionGas: SPONSOR_FEE * 1_000_000n / SPONSOR_GAS,
      };
    },
    async plan(index) {
      const w = sub(index);
      await sleep(50);
      try {
        const f = sponsorFee(index, [], true);
        // The gas account is named only with credit that covers the fee (sponsorFee checks), and says how much.
        const creditUsd = f.payer === 'gas-account' ? Number(gasBalance) / 1e6 : undefined;
        return { payer: f.payer, ...(f.token ? { token: f.token } : {}), ...(creditUsd !== undefined ? { creditUsd } : {}), text: planText(f.payer, f.token, w.label, { creditUsd }) };
      } catch {
        return { payer: 'none', text: planText('none', undefined, w.label) };
      }
    },
  };

  return {
    gate,
    ledger,
    /** An account was made for a website (mock-dapp.ts): its sheets say "Account for <host>". */
    markWebsite: (index: number, origin: string) => void websites.set(index, origin),
    /** The accounts as recorded, no delay (the demo's stand-in for the live core's records-only list, snap.quick.all). */
    records: () => {
      subWalletsReady();
      return subWallets.map(view);
    },
    /** An account's name, undefined when there is no such account. */
    labelOf: (index: number) => {
      subWalletsReady();
      return subWallets.find((w) => w.index === index)?.label;
    },
    /** An app signed something as account `index` (protocols/mock-context.ts): recorded in its apps, as live. */
    recordUse(index: number, app: Protocol) {
      if (app === 'other') return;
      const w = subWallets.find((x) => x.index === index);
      if (w && !appsOf(w).includes(app)) w.apps = [...(w.apps ?? []), app];
    },
    /** For the in-app protocols' on-demand funding (protocols/mock-context.ts). */
    funding: { planFunding, fundAndWait: subWalletsApi.fundAndWait },
    /** The demo sponsor, for the in-app protocols (protocols/mock-context.ts). */
    sponsor,
    areas: { balances, payments, swaps: swapsApi, subWallets: subWalletsApi, portfolio, perps, markets, activity: activityApi, access, gas, sponsor: sponsorApi },
  };
}

function fmt(amount: bigint) {
  return (Number(amount) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 });
}
