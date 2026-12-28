"use client";
// SNAP! perps: long or short with encrypted size, side, margin and stop-loss. Markets and your private account
// on the left, the order ticket on the right, and open positions below, each with a hidden stop-loss and
// take-profit you can change or remove.
import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Check, CircleAlert, LoaderCircle, Lock, Pencil, RefreshCw, X } from "lucide-react";
import { formatAmount, parseAmount, type PerpMarket, type Position, type Progress, type SignIntent, type Step } from "@snap/utils/mock";

import { isCancel } from "../ConfirmSheet";
import { usd } from "../data";
import { mask, useHideBalances } from "../privacy";
import { TokenIcon } from "../Icons";
import { getSnap } from "../snap";
import TxLink from "../TxLink";
import { pollEvery, usePoll } from "./pacing";
import type { AppViewProps } from "./catalog";
import { errorText } from "../errors";
import { mainFeePayer, mainGasWei } from "../gas";
import { STOCK_SYMBOLS } from "../stocks";
import { recheckProtection } from "../protection";

// ------------------------------------------------------------------ formatting

const price = (n: number) =>
  "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: n < 10 ? 4 : 2 });
const pct = (n: number, digits = 2) => `${n > 0 ? "+" : ""}${n.toFixed(digits)}%`;
const signedUsd = (n: number) => (n > 0 ? "+" : n < 0 ? "-" : "") + usd(Math.abs(n));
const sideClass = (side: "long" | "short") => (side === "long" ? "ppLong" : "ppShort");
const tone = (n: number) => (n > 0 ? "ppUp" : n < 0 ? "ppDown" : "");

/** A positive price from what was typed: undefined when empty, NaN when it is not a usable number. */
function priceInput(text: string): number | undefined {
  const clean = text.replace(/[$,\s]/g, "");
  if (!clean) return undefined;
  const n = Number(clean);
  return Number.isFinite(n) && n > 0 ? n : NaN;
}

/**
 * A market's terms, as fractions: what SnapPerps keeps as maintenance margin and charges per side as a trading fee.
 * From the core when it passes them (PerpMarket), else the deployed terms (contracts/scripts/deploy-modules.ts):
 * crypto 1% and 0.05%, stocks 2% and 0.08%.
 */
function termsOf(market: PerpMarket): { maintenance: number; fee: number } {
  const stock = (STOCK_SYMBOLS as readonly string[]).includes(market.symbol);
  return { maintenance: market.maintenanceRate ?? (stock ? 0.02 : 0.01), fee: market.tradingFeeRate ?? (stock ? 0.0008 : 0.0005) };
}

/**
 * How far the price can move against a new position before it is liquidated, as a fraction: margin/size less both
 * trading fees and the maintenance margin (the core's liquidationPrice, at opening: borrowing adds up later).
 */
const liquidationMove = (market: PerpMarket, leverage: number) => {
  const t = termsOf(market);
  return Math.max(0, 1 / leverage - (2 * t.fee + t.maintenance));
};
const liquidation = (side: "long" | "short", entry: number, move: number) => (side === "long" ? entry * (1 - move) : entry * (1 + move));

/** SnapPerps' smallest margin (utils live/perps.ts MIN_MARGIN): 10 USDC. */
const MIN_MARGIN = 10_000_000n;
/**
 * BNB sent with each order for the keepers (2 × SnapPerps.keeperFee, 0.0005 BNB), back if it's cancelled before it
 * fills: the core's PerpMarket.keeperFeeWei when it passes it, else the deployed figure.
 */
const KEEPER_FEES_WEI = 1_000_000_000_000_000n;

/** Checks a stop-loss and take-profit against a reference price; returns plain-words problems. */
function checkRules(side: "long" | "short", ref: number, sl: number | undefined, tp: number | undefined, liq?: number) {
  const errors: { sl?: string; tp?: string } = {};
  const refText = price(ref);
  if (sl !== undefined) {
    if (Number.isNaN(sl)) errors.sl = "Enter a price above zero";
    else if (side === "long" && sl >= ref) errors.sl = `For a long, set it below ${refText}`;
    else if (side === "short" && sl <= ref) errors.sl = `For a short, set it above ${refText}`;
    else if (liq !== undefined && (side === "long" ? sl <= liq : sl >= liq))
      errors.sl = `Past the liquidation price (${price(liq)}), so it would never trigger`;
  }
  if (tp !== undefined) {
    if (Number.isNaN(tp)) errors.tp = "Enter a price above zero";
    else if (side === "long" && tp <= ref) errors.tp = `For a long, set it above ${refText}`;
    else if (side === "short" && tp >= ref) errors.tp = `For a short, set it below ${refText}`;
  }
  return errors;
}



// ------------------------------------------------------------------ what each action does (the confirmation sheet)
//
// What SnapPerps (contracts/contracts/SnapPerps.sol) keeps public: the trader's address, the market, the keeper fees
// in BNB, when an order was placed, filled, changed or closed, the fill and close prices, and whether a close came
// from a hidden check (stop-loss, take-profit or liquidation, never which one) or from the trader. Encrypted: size,
// side, margin, limit price, both triggers and the payout.

const sideWord = (side: "long" | "short") => (side === "long" ? "Long" : "Short");

function openIntent(o: {
  market: PerpMarket;
  side: "long" | "short";
  margin: bigint;
  leverage: number;
  limitPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
}): SignIntent {
  const { market, side, leverage } = o;
  return {
    title: `Open ${market.symbol} ${side} ${leverage}x`,
    rows: [
      { label: "Market", value: `${market.symbol}-PERP${market.testOnly ? " (test market, no real value)" : ""}` },
      { label: "Side", value: sideWord(side) },
      { label: "Margin", value: `${formatAmount(o.margin, 6, 2)} USDC, from your private balance` },
      { label: "Leverage", value: `${leverage}x` },
      { label: "Position size", value: usd((Number(o.margin) / 1e6) * leverage) },
      {
        label: "Order",
        value: o.limitPrice !== undefined ? `Limit at ${price(o.limitPrice)}` : `Market, about ${price(market.markPrice)}`,
      },
      ...(o.stopLoss === undefined && o.takeProfit === undefined
        ? [{ label: "Stop-loss, take-profit", value: "None" }]
        : [
            { label: "Stop-loss", value: o.stopLoss !== undefined ? price(o.stopLoss) : "None" },
            { label: "Take-profit", value: o.takeProfit !== undefined ? price(o.takeProfit) : "None" },
          ]),
      { label: "Keeper fees", value: "0.001 BNB from your main address (the gas account can't pay these), back if you cancel before it fills" },
    ],
    private: [
      "Side, size, margin and leverage",
      "Whether it's a market or limit order, and the limit price",
      "Your stop-loss and take-profit",
      "Your profit or loss, and what you get back",
    ],
    public: [
      `That your main address placed an order on the ${market.symbol} market, and when`,
      "The keeper fees in BNB",
      "The fill price and time once it fills, and later the close price",
      "If a hidden check closes it, that it did (not whether it was the stop-loss, take-profit or liquidation)",
      "First order only: that the perps contract may move your private USDC",
    ],
    feePayer: mainFeePayer(),
    steps: [
      { label: "Allow perps to use your private USDC", functionName: "setOperator", optional: true },
      { label: "Place the order", functionName: "placeOrder" },
    ],
  };
}

function closeIntent(p: Position): SignIntent {
  const side = p.side === "short" ? "short" : "long";
  const label = `${p.market} ${side}`;
  const margin = p.marginUsd !== undefined ? [{ label: "Margin", value: usd(p.marginUsd) }] : [];
  // No entry price: an order that hasn't filled, which is cancelled.
  if (p.entryPrice === undefined)
    return {
      title: `Cancel your unfilled ${label} order`,
      rows: [
        { label: "Order", value: `${p.market}-PERP, ${sideWord(side)}` },
        ...margin,
        { label: "Comes back", value: "The margin, to your private balance, and the keeper fees, in BNB" },
      ],
      private: ["Side, size and margin", "How much comes back"],
      public: ["That your main address cancelled this order, and when", "The keeper fees returned in BNB"],
      feePayer: mainFeePayer(),
      steps: [{ label: "Cancel the order", functionName: "cancelOrder" }],
    };
  return {
    title: `Close ${label}`,
    rows: [
      { label: "Position", value: `${p.market}-PERP, ${sideWord(side)}` },
      { label: "Size", value: usd(p.sizeUsd) },
      ...margin,
      { label: "Profit or loss now", value: `${p.pnlUsd > 0 ? "+" : p.pnlUsd < 0 ? "-" : ""}${usd(Math.abs(p.pnlUsd))}` },
      { label: "Closes at", value: "The next price posted. The keeper settles it" },
      { label: "Goes to", value: "Your private balance: margin plus or minus profit and loss" },
    ],
    private: ["Side, size and margin", "Your profit or loss, and what you get back"],
    public: ["That your main address asked to close this position, and when", "The close price"],
    feePayer: mainFeePayer(),
    // One signature: a close request, or settling a close that's already due (the core picks).
    steps: [{ label: "Close" }],
  };
}

function rulesIntent(p: Position, sl: number | undefined, tp: number | undefined): SignIntent {
  const side = p.side === "short" ? "short" : "long";
  const change = (before: number | undefined, after: number | undefined) =>
    after === undefined ? (before === undefined ? "None" : `Remove (was ${price(before)})`) : before === after ? `${price(after)}, unchanged` : price(after);
  return {
    title: `Update stop-loss and take-profit on ${p.market} ${side}`,
    rows: [
      { label: "Position", value: `${p.market}-PERP, ${sideWord(side)}` },
      { label: "Stop-loss", value: change(p.stopLoss, sl) },
      { label: "Take-profit", value: change(p.takeProfit, tp) },
      { label: "Counts from", value: "The next price posted" },
    ],
    private: ["The new stop-loss and take-profit, and whether either is removed", "Side, size and margin"],
    public: ["That your main address changed this position's hidden levels, and when"],
    feePayer: mainFeePayer(),
    steps: [{ label: "Update the hidden levels", functionName: "updateTriggers" }],
  };
}

// ------------------------------------------------------------------ progress

type Plan = { step: Step; label: string }[];
const OPEN_PLAN: Plan = [
  { step: "encrypting", label: "Hide size, side and margin" },
  { step: "signing", label: "Sign" },
  { step: "sending", label: "Send" },
  { step: "confirming", label: "Confirm on-chain" },
  { step: "waiting-batch", label: "Fill check" },
];
const CLOSE_PLAN: Plan = [
  { step: "signing", label: "Sign" },
  { step: "sending", label: "Send" },
  { step: "confirming", label: "Confirm on-chain" },
  { step: "decrypting", label: "Settle and return margin" },
];
const RULES_PLAN: Plan = [
  { step: "encrypting", label: "Hide the new levels" },
  { step: "signing", label: "Sign" },
  { step: "sending", label: "Send" },
  { step: "confirming", label: "Confirm on-chain" },
];

interface Run {
  plan: Plan;
  step?: Step;
  detail?: string;
  /** Sent, not confirmed yet: its transaction. */
  hash?: string;
}

/** One action at a time: its progress, its error and what it did. */
function useAction() {
  const [run, setRun] = useState<Run | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  /** The transactions of what it did (an operator approval may come before the first open), for the BscScan links. */
  const [doneHashes, setDoneHashes] = useState<string[]>([]);
  /** A calm note, e.g. after the confirmation sheet was cancelled. */
  const [note, setNote] = useState<string | null>(null);

  async function start(plan: Plan, action: (onProgress: (p: Progress) => void) => Promise<unknown>, success: string) {
    setError(null);
    setDone(null);
    setDoneHashes([]);
    setNote(null);
    setRun({ plan });
    const sent: string[] = [];
    try {
      const result = await action(({ step, detail, hash }) => {
        if (hash) sent.push(hash);
        setRun((r) => {
          if (!r) return r;
          const known = r.plan.some((s) => s.step === step);
          return { plan: known ? r.plan : [...r.plan, { step, label: step }], step, detail, hash: hash ?? r.hash };
        });
      });
      setDone(success);
      setDoneHashes([...sent, ...(hashOf(result) ? [hashOf(result)!] : [])]);
      return true;
    } catch (e) {
      // Cancelled in the confirmation sheet: nothing went out, and the form is ready to try again.
      if (isCancel(e)) setNote("Cancelled. Nothing was sent.");
      else setError(errorText(e));
      return false;
    } finally {
      setRun(null);
    }
  }
  const clear = () => {
    setError(null);
    setDone(null);
    setNote(null);
  };
  return { run, busy: run !== null, error, done, doneHashes, note, start, clear };
}

function Steps({ run }: { run: Run }) {
  const at = run.step ? run.plan.findIndex((s) => s.step === run.step) : -1;
  return (
    <div className="ppSteps" role="status" aria-live="polite">
      <ol>
        {run.plan.map((s, i) => {
          const state = i < at ? "ppDone" : i === at ? "ppActive" : "ppTodo";
          return (
            <li key={s.step} className={state}>
              <span className="ppStepMark">
                {state === "ppDone" ? <Check size={12} /> : state === "ppActive" ? <LoaderCircle size={12} className="ppSpin" /> : null}
              </span>
              {s.label}
            </li>
          );
        })}
      </ol>
      <p>{run.detail ?? (at < 0 ? "Getting ready…" : " ")}</p>
      <TxLink hash={run.hash} label="Sent: view it on BscScan" />
    </div>
  );
}

/** The transaction hash an action resolved with (TxResult), if any. */
function hashOf(result: unknown): string | undefined {
  const hash = result && typeof result === "object" && "hash" in result ? result.hash : undefined;
  return typeof hash === "string" ? hash : undefined;
}

function Notice({ error, done, note, hashes }: { error: string | null; done: string | null; note?: string | null; hashes?: string[] }) {
  if (error)
    return (
      <p className="ppNotice ppNoticeError" role="alert">
        <CircleAlert size={15} /> {error}
      </p>
    );
  if (done)
    return (
      <p className="ppNotice ppNoticeDone" role="status">
        <Check size={15} /> {done}
        <TxLink hashes={hashes} before=" " />
      </p>
    );
  if (note)
    return (
      <p className="ppNotice" role="status" style={{ background: "var(--soft)", color: "var(--ink)" }}>
        <CircleAlert size={15} /> {note}
      </p>
    );
  return null;
}

// ------------------------------------------------------------------ the screen

export default function PerpsApp({ changed }: AppViewProps) {
  const { hidden } = useHideBalances();
  const [markets, setMarkets] = useState<PerpMarket[] | null>(null);
  const [positions, setPositions] = useState<Position[] | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [marketId, setMarketId] = useState(0);

  /** Markets (prices) and positions; the private balance (a decryption) only when asked: on open and after an action. */
  const load = useCallback(async (withBalance = true) => {
    try {
      const snap = await getSnap();
      const [m, p, b] = await Promise.all([snap.perps.markets(), snap.perps.positions(), withBalance ? snap.balances.private() : null]);
      setMarkets(m);
      setPositions(p);
      if (b) setBalance(b.find((x) => x.asset === "USDC")?.amount ?? 0n);
      setLoadError(null);
    } catch (e) {
      setLoadError(errorText(e));
    }
  }, []);

  // Load now, then keep positions and prices fresh while the screen is open (an order form: every 15 s, 30 s in the
  // extension), one read at a time and only while visible (apps/pacing.ts). The balance changes only with an action.
  useEffect(() => {
    void load();
  }, [load]);
  usePoll(() => load(false), pollEvery(15_000), [load], { immediate: false });

  const market = markets?.find((m) => m.id === marketId) ?? markets?.[0];
  const after = () => {
    changed();
    // Protection slows to a check every few minutes while nothing changes: a new or changed position is checked now.
    recheckProtection();
    return load();
  };

  const inPositions = positions?.reduce((t, p) => t + (p.marginUsd ?? 0), 0) ?? 0;
  const openPnl = positions?.reduce((t, p) => t + p.pnlUsd, 0) ?? 0;

  return (
    <div className="pp">
      <p className="ppPrivacy">
        <Lock size={15} />
        <span>
          <b>Size, side, margin and your stop-loss stay hidden on-chain.</b> Only you can see them.
        </span>
      </p>

      {loadError && !markets && (
        <div className="plate ppCard ppLoadError">
          <p>Couldn&apos;t load the markets: {loadError}</p>
          <button type="button" className="key sm ppSoft" onClick={() => void load()}>
            <RefreshCw size={14} /> Try again
          </button>
        </div>
      )}

      <div className="ppGrid">
        <aside className="ppSide">
          <section className="plate ppCard ppMarkets" aria-label="Markets">
            <h2 className="ppLabel">Markets</h2>
            {!markets && !loadError && <p className="ppMuted ppPad">Loading markets…</p>}
            <div className="ppMarketList">
              {markets?.map((m) => (
                <button
                  type="button"
                  key={m.id}
                  className="ppMarket"
                  aria-pressed={m.id === market?.id}
                  onClick={() => setMarketId(m.id)}
                >
                  <TokenIcon symbol={m.symbol} size={26} />
                  <span className="ppMarketName">
                    <b>{m.symbol}</b>
                    {m.testOnly && (
                      <span className="ppTest" title="A test market on testnet: it has no real value">
                        test
                      </span>
                    )}
                    <small>Up to {m.maxLeverage}x</small>
                  </span>
                  <span className="ppMarketPrice">
                    <span>{price(m.markPrice)}</span>
                    <small className={tone(m.change24h)}>{pct(m.change24h)}</small>
                  </span>
                </button>
              ))}
            </div>
          </section>

          <section className="plate ppCard ppAccount" aria-label="Your perps account">
            <h2 className="ppLabel">Your account</h2>
            <dl>
              <div>
                <dt>Private USDC</dt>
                <dd>{balance === null ? "…" : mask(hidden, `${formatAmount(balance, 6, 2)} USDC`)}</dd>
              </div>
              <div>
                <dt>Margin in use</dt>
                <dd>{positions ? mask(hidden, usd(inPositions)) : "…"}</dd>
              </div>
              <div>
                <dt>Open PnL</dt>
                <dd className={hidden ? "" : tone(openPnl)}>{positions ? mask(hidden, signedUsd(openPnl)) : "…"}</dd>
              </div>
            </dl>
          </section>
        </aside>

        {market ? (
          <Ticket market={market} balance={balance} hidden={hidden} after={after} />
        ) : (
          <section className="plate ppCard ppTicket ppEmptyTicket">
            <p className="ppMuted">{loadError ? "No markets to show." : "Loading the order ticket…"}</p>
          </section>
        )}
      </div>

      <Positions positions={positions} markets={markets ?? []} hidden={hidden} after={after} />
    </div>
  );
}

// ------------------------------------------------------------------ order ticket

function leveragePresets(max: number) {
  const list = [1, 2, 5, 10, 20, 50].filter((n) => n <= max);
  if (!list.includes(max)) list.push(max);
  return list;
}

function Ticket({
  market,
  balance,
  hidden,
  after,
}: {
  market: PerpMarket;
  balance: bigint | null;
  hidden: boolean;
  after: () => Promise<void>;
}) {
  const [side, setSide] = useState<"long" | "short">("long");
  const [marginText, setMarginText] = useState("");
  const [leverage, setLeverage] = useState(Math.min(5, market.maxLeverage));
  const [limit, setLimit] = useState(false);
  const [limitText, setLimitText] = useState("");
  const [slText, setSlText] = useState("");
  const [tpText, setTpText] = useState("");
  const action = useAction();

  // A new market keeps the margin but starts its prices afresh, with leverage inside the market's limit.
  const [forMarket, setForMarket] = useState(market.id);
  if (forMarket !== market.id) {
    setForMarket(market.id);
    setLimitText("");
    setSlText("");
    setTpText("");
    setLeverage((l) => Math.min(l, market.maxLeverage));
  }

  const edit =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v);
      if (!action.busy) action.clear();
    };

  // Margin
  let margin: bigint | undefined;
  let marginError: string | undefined;
  if (marginText.trim()) {
    try {
      margin = parseAmount(marginText);
      if (margin <= 0n) marginError = "Enter an amount above zero";
      else if (margin < MIN_MARGIN) marginError = "At least 10 USDC of margin";
      else if (balance !== null && margin > balance) marginError = "More than your private USDC";
    } catch (e) {
      marginError = errorText(e);
    }
  }
  const marginUsd = margin && !marginError ? Number(margin) / 1e6 : 0;

  // Entry, stops and the estimate
  const limitPrice = limit ? priceInput(limitText) : undefined;
  const limitError = limit && limitPrice !== undefined && Number.isNaN(limitPrice) ? "Enter a price above zero" : undefined;
  const entry = limitPrice !== undefined && !Number.isNaN(limitPrice) ? limitPrice : market.markPrice;
  const move = liquidationMove(market, leverage);
  const liq = liquidation(side, entry, move);
  const sl = priceInput(slText);
  const tp = priceInput(tpText);
  const rules = checkRules(side, entry, sl, tp, liq);

  // The keeper fees go with the order as BNB from the main address: the gas station pays network fees, never this.
  const bnb = mainGasWei();
  const noKeeperBnb = bnb !== undefined && bnb <= (market.keeperFeeWei ?? KEEPER_FEES_WEI);
  const missing = !marginText.trim()
    ? "Enter margin"
    : limit && limitPrice === undefined
      ? "Enter a limit price"
      : noKeeperBnb
        ? "Needs a little over 0.001 BNB at your main address for keeper fees"
        : undefined;
  const invalid = !!(marginError || limitError || rules.sl || rules.tp);
  const sideName = side === "long" ? "Long" : "Short";

  async function open() {
    if (margin === undefined || invalid || missing) return;
    const ok = await action.start(
      OPEN_PLAN,
      async (onProgress) => {
        const snap = await getSnap();
        const order = {
          market: market.id,
          side,
          margin,
          leverage,
          limitPrice: limit ? limitPrice : undefined,
          stopLoss: sl,
          takeProfit: tp,
        };
        return snap.perps.open(order, { onProgress, intent: openIntent({ ...order, market }) });
      },
      `${sideName} ${market.symbol} ${leverage}x is open. It's in your positions below.`,
    );
    if (ok) {
      setMarginText("");
      setLimitText("");
      setSlText("");
      setTpText("");
      await after();
    }
  }

  const setShare = (share: number) => {
    if (balance === null) return;
    const amount = (balance * BigInt(share)) / 100n;
    edit(setMarginText)(formatAmount(amount, 6, 2).replace(/,/g, ""));
  };

  return (
    <section className={`plate ppCard ppTicket ${sideClass(side)}`} aria-label="Order ticket">
      <header className="ppMarketHead">
        <TokenIcon symbol={market.symbol} size={44} />
        <div>
          <h2>
            {market.symbol}-PERP
            {market.testOnly && <span className="ppTest">test</span>}
          </h2>
          <p className="ppMuted">Up to {market.maxLeverage}x leverage</p>
        </div>
        <div className="ppHeadPrice">
          <b>{price(market.markPrice)}</b>
          <span className={tone(market.change24h)}>{pct(market.change24h)} 24h</span>
        </div>
      </header>

      <div className="ppTicketBody">
        <div className="ppCol">
          <div className="ppSegment" role="radiogroup" aria-label="Side">
            {(["long", "short"] as const).map((s) => (
              <button
                type="button"
                key={s}
                role="radio"
                aria-checked={side === s}
                className={sideClass(s)}
                disabled={action.busy}
                onClick={() => edit(setSide)(s)}
              >
                {s === "long" ? "Long" : "Short"}
              </button>
            ))}
          </div>

          <div className="ppField">
            <div className="ppFieldHead">
              <label htmlFor="pp-margin">
                Margin <span className="ppMuted">· min 10 USDC</span>
              </label>
              <span className="ppMuted">
                Private balance: {balance === null ? "…" : mask(hidden, `${formatAmount(balance, 6, 2)} USDC`)}
              </span>
            </div>
            <div className={`ppInput ${marginError ? "ppInvalid" : ""}`}>
              <input
                id="pp-margin"
                inputMode="decimal"
                autoComplete="off"
                placeholder="0.00"
                value={marginText}
                disabled={action.busy}
                onChange={(e) => edit(setMarginText)(e.target.value)}
              />
              <span className="ppUnit">USDC</span>
            </div>
            <div className="ppChips">
              {[25, 50, 100].map((share) => (
                <button type="button" key={share} disabled={action.busy || balance === null} onClick={() => setShare(share)}>
                  {share === 100 ? "Max" : `${share}%`}
                </button>
              ))}
            </div>
            {marginError && <p className="ppFieldError">{marginError}</p>}
          </div>

          <div className="ppField">
            <div className="ppFieldHead">
              <label htmlFor="pp-leverage">Leverage</label>
              <b className="ppLeverage">{leverage}x</b>
            </div>
            <input
              id="pp-leverage"
              type="range"
              className="ppRange"
              min={1}
              max={market.maxLeverage}
              step={1}
              value={leverage}
              disabled={action.busy}
              style={{ "--pp-fill": `${((leverage - 1) / Math.max(1, market.maxLeverage - 1)) * 100}%` } as CSSProperties}
              onChange={(e) => edit(setLeverage)(Number(e.target.value))}
            />
            <div className="ppChips">
              {leveragePresets(market.maxLeverage).map((n) => (
                <button
                  type="button"
                  key={n}
                  aria-pressed={leverage === n}
                  disabled={action.busy}
                  onClick={() => edit(setLeverage)(n)}
                >
                  {n}x
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="ppCol">
          <div className="ppField">
            <div className="ppFieldHead">
              <span className="ppFieldTitle">Order</span>
              <div className="ppMiniSegment" role="radiogroup" aria-label="Order type">
                <button type="button" role="radio" aria-checked={!limit} disabled={action.busy} onClick={() => edit(setLimit)(false)}>
                  Market
                </button>
                <button type="button" role="radio" aria-checked={limit} disabled={action.busy} onClick={() => edit(setLimit)(true)}>
                  Limit
                </button>
              </div>
            </div>
            {limit ? (
              <>
                <div className={`ppInput ${limitError ? "ppInvalid" : ""}`}>
                  <span className="ppUnit">$</span>
                  <input
                    aria-label="Limit price"
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder={market.markPrice.toString()}
                    value={limitText}
                    disabled={action.busy}
                    onChange={(e) => edit(setLimitText)(e.target.value)}
                  />
                </div>
                {limitError && <p className="ppFieldError">{limitError}</p>}
              </>
            ) : (
              <p className="ppHint">Fills at the mark price, about {price(market.markPrice)}.</p>
            )}
          </div>

          <div className="ppField">
            <div className="ppFieldHead">
              <span className="ppFieldTitle">Stop-loss and take-profit</span>
              <span className="ppMuted">Optional</span>
            </div>
            <div className="ppPair">
              <div>
                <div className={`ppInput ${rules.sl ? "ppInvalid" : ""}`}>
                  <span className="ppUnit">SL $</span>
                  <input
                    aria-label="Stop-loss price"
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder={side === "long" ? "Below entry" : "Above entry"}
                    value={slText}
                    disabled={action.busy}
                    onChange={(e) => edit(setSlText)(e.target.value)}
                  />
                </div>
                {rules.sl && <p className="ppFieldError">{rules.sl}</p>}
              </div>
              <div>
                <div className={`ppInput ${rules.tp ? "ppInvalid" : ""}`}>
                  <span className="ppUnit">TP $</span>
                  <input
                    aria-label="Take-profit price"
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder={side === "long" ? "Above entry" : "Below entry"}
                    value={tpText}
                    disabled={action.busy}
                    onChange={(e) => edit(setTpText)(e.target.value)}
                  />
                </div>
                {rules.tp && <p className="ppFieldError">{rules.tp}</p>}
              </div>
            </div>
            <p className="ppHint">
              <Lock size={12} /> Hidden, so no one can see or hunt your stops.
            </p>
          </div>

          <dl className="ppSummary">
            <div>
              <dt>Position size</dt>
              <dd>{marginUsd ? usd(marginUsd * leverage) : "—"}</dd>
            </div>
            <div>
              <dt>Entry</dt>
              <dd>{limit && limitPrice !== undefined && !limitError ? price(entry) : `~${price(market.markPrice)}`}</dd>
            </div>
            <div>
              <dt>Est. liquidation</dt>
              <dd>
                ~{price(liq)}
                <small>{(move * 100).toFixed(1)}% move against you</small>
              </dd>
            </div>
          </dl>

          <button
            type="button"
            className={`key lg wide ppOpen ${sideClass(side)}`}
            disabled={action.busy || !!missing || invalid}
            onClick={open}
          >
            {action.busy ? (
              <>
                <LoaderCircle size={16} className="ppSpin" /> Opening…
              </>
            ) : (
              missing ?? `Open ${side} ${market.symbol} · ${leverage}x`
            )}
          </button>
          {action.run && <Steps run={action.run} />}
          <Notice error={action.error} done={action.done} note={action.note} hashes={action.doneHashes} />
          <p className="ppFoot">Estimated at opening: maintenance margin and both trading fees included; borrowing moves it closer over time.</p>
        </div>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ positions

function Positions({
  positions,
  markets,
  hidden,
  after,
}: {
  positions: Position[] | null;
  markets: PerpMarket[];
  hidden: boolean;
  after: () => Promise<void>;
}) {
  const action = useAction();
  const [target, setTarget] = useState<{ id: string; kind: "close" | "rules" } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; sl: string; tp: string } | null>(null);

  async function close(p: Position) {
    setConfirming(null);
    setEditing(null);
    setTarget({ id: p.id, kind: "close" });
    const ok = await action.start(
      CLOSE_PLAN,
      async (onProgress) => (await getSnap()).perps.close(p.id, { onProgress, intent: closeIntent(p) }),
      p.entryPrice === undefined
        ? `Cancelled the ${p.market} order. The margin is back in your private USDC, the keeper fees in BNB.`
        : `Closed ${p.side} ${p.market}. Margin and PnL are back in your private USDC.`,
    );
    if (ok) await after();
    setTarget(null);
  }

  async function saveRules(p: Position, sl: number | undefined, tp: number | undefined) {
    setTarget({ id: p.id, kind: "rules" });
    const ok = await action.start(
      RULES_PLAN,
      async (onProgress) =>
        (await getSnap()).perps.setRules(
          p.id,
          { stopLoss: sl ?? null, takeProfit: tp ?? null },
          { onProgress, intent: rulesIntent(p, sl, tp) },
        ),
      `Updated the stop-loss and take-profit on ${p.market}.`,
    );
    if (ok) {
      setEditing(null);
      await after();
    }
    setTarget(null);
  }

  const columns = 9;

  return (
    <section className="plate ppCard ppPositions" aria-label="Positions">
      <header className="ppPositionsHead">
        <h2>
          Positions {positions && positions.length > 0 && <span>{positions.length}</span>}
        </h2>
        <span className="ppMuted">
          <Lock size={12} /> Only you can see these
        </span>
      </header>
      <Notice error={action.error} done={action.done} note={action.note} hashes={action.doneHashes} />

      {!positions ? (
        <p className="ppMuted ppPad">Loading positions…</p>
      ) : positions.length === 0 ? (
        <p className="ppEmpty">No open positions. Pick a market and open one above.</p>
      ) : (
        <div className="ppTableWrap">
          <table className="ppTable">
            <thead>
              <tr>
                <th>Market</th>
                <th className="ppNum">Size</th>
                <th className="ppNum">Entry</th>
                <th className="ppNum">Mark</th>
                <th className="ppNum">PnL</th>
                <th className="ppNum">Liq. price</th>
                <th>Stop-loss / take-profit</th>
                <th>Risk</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {positions.map((p) => {
                const side = p.side === "short" ? "short" : "long";
                const lev = p.marginUsd ? Math.round((p.sizeUsd / p.marginUsd) * 10) / 10 : undefined;
                const pnlPct = p.marginUsd ? (p.pnlUsd / p.marginUsd) * 100 : undefined;
                const mark = p.markPrice ?? markets.find((m) => m.symbol === p.market)?.markPrice;
                const busyHere = target?.id === p.id && action.busy;
                const risk = Math.max(0, Math.min(1, p.risk));
                const riskLevel = risk >= 0.6 ? "high" : risk >= 0.3 ? "medium" : "low";
                const riskClass = riskLevel === "high" ? "ppHigh" : riskLevel === "medium" ? "ppMedium" : "ppLow";
                const isEditing = editing?.id === p.id;
                return (
                  <PositionRows
                    key={p.id}
                    columns={columns}
                    extra={
                      busyHere && action.run ? (
                        <Steps run={action.run} />
                      ) : isEditing && mark !== undefined ? (
                        <RulesForm
                          position={p}
                          side={side}
                          mark={mark}
                          initial={editing}
                          busy={action.busy}
                          onChange={(sl, tp) => setEditing({ id: p.id, sl, tp })}
                          onCancel={() => setEditing(null)}
                          onSave={(sl, tp) => saveRules(p, sl, tp)}
                        />
                      ) : null
                    }
                  >
                    <td>
                      <div className="ppPosMarket">
                        <b>{p.market}</b>
                        <span className={`ppSide ${sideClass(side)}`}>
                          {side === "long" ? "Long" : "Short"}
                          {lev ? ` ${lev}x` : ""}
                        </span>
                      </div>
                    </td>
                    <td className="ppNum">
                      {mask(hidden, usd(p.sizeUsd))}
                      {p.marginUsd !== undefined && <small>Margin {mask(hidden, usd(p.marginUsd))}</small>}
                    </td>
                    <td className="ppNum">{p.entryPrice !== undefined ? price(p.entryPrice) : "—"}</td>
                    <td className="ppNum">{mark !== undefined ? price(mark) : "—"}</td>
                    <td className={`ppNum ${hidden ? "" : tone(p.pnlUsd)}`}>
                      {mask(hidden, signedUsd(p.pnlUsd))}
                      {pnlPct !== undefined && <small className={tone(pnlPct)}>{pct(pnlPct, 1)}</small>}
                    </td>
                    <td className="ppNum">{p.liquidationPrice !== undefined ? price(p.liquidationPrice) : "—"}</td>
                    <td>
                      <div className="ppRules">
                        <span>
                          <i>SL</i> {p.stopLoss !== undefined ? price(p.stopLoss) : <em>None</em>}
                        </span>
                        <span>
                          <i>TP</i> {p.takeProfit !== undefined ? price(p.takeProfit) : <em>None</em>}
                        </span>
                      </div>
                    </td>
                    <td>
                      <div
                        className={`ppRisk ${riskClass}`}
                        title={`${Math.round(risk * 100)}% of the way to liquidation`}
                        aria-label={`Risk ${riskLevel}: ${Math.round(risk * 100)}% of the way to liquidation`}
                      >
                        <span className="ppRiskBar">
                          <span style={{ width: `${Math.max(4, risk * 100)}%` }} />
                        </span>
                        <small>{riskLevel === "high" ? "High" : riskLevel === "medium" ? "Medium" : "Low"}</small>
                      </div>
                    </td>
                    <td>
                      <div className="ppActions">
                        {confirming === p.id ? (
                          <>
                            <button type="button" className="key danger sm ppDanger" disabled={action.busy} onClick={() => close(p)}>
                              Confirm close
                            </button>
                            <button type="button" className="key sm icon ppIcon" aria-label="Keep it open" onClick={() => setConfirming(null)}>
                              <X size={15} />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="key sm ppSoft"
                              disabled={action.busy || mark === undefined}
                              aria-expanded={isEditing}
                              onClick={() => {
                                action.clear();
                                setEditing(
                                  isEditing
                                    ? null
                                    : { id: p.id, sl: p.stopLoss?.toString() ?? "", tp: p.takeProfit?.toString() ?? "" },
                                );
                              }}
                            >
                              <Pencil size={13} /> SL/TP
                            </button>
                            <button
                              type="button"
                              className="key sm ppSoft"
                              disabled={action.busy}
                              onClick={() => {
                                action.clear();
                                setConfirming(p.id);
                              }}
                            >
                              {busyHere && target?.kind === "close" ? <LoaderCircle size={13} className="ppSpin" /> : null}
                              Close
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </PositionRows>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function PositionRows({ columns, extra, children }: { columns: number; extra: ReactNode; children: ReactNode }) {
  return (
    <>
      <tr className={extra ? "ppHasExtra" : undefined}>{children}</tr>
      {extra && (
        <tr className="ppExtra">
          <td colSpan={columns}>{extra}</td>
        </tr>
      )}
    </>
  );
}

function RulesForm({
  position,
  side,
  mark,
  initial,
  busy,
  onChange,
  onCancel,
  onSave,
}: {
  position: Position;
  side: "long" | "short";
  mark: number;
  initial: { sl: string; tp: string };
  busy: boolean;
  onChange: (sl: string, tp: string) => void;
  onCancel: () => void;
  onSave: (sl: number | undefined, tp: number | undefined) => void;
}) {
  const sl = priceInput(initial.sl);
  const tp = priceInput(initial.tp);
  const errors = checkRules(side, mark, sl, tp, position.liquidationPrice);
  const unchanged = sl === position.stopLoss && tp === position.takeProfit;

  return (
    <form
      className="ppRulesForm"
      onSubmit={(e) => {
        e.preventDefault();
        if (!errors.sl && !errors.tp && !unchanged) onSave(sl, tp);
      }}
    >
      <div className="ppRulesFields">
        <div>
          <span className="ppLabel">Stop-loss</span>
          <div className={`ppInput ${errors.sl ? "ppInvalid" : ""}`}>
            <span className="ppUnit">$</span>
            <input
              inputMode="decimal"
              autoComplete="off"
              aria-label="Stop-loss price"
              placeholder="None"
              value={initial.sl}
              disabled={busy}
              onChange={(e) => onChange(e.target.value, initial.tp)}
            />
          </div>
          {errors.sl && <p className="ppFieldError">{errors.sl}</p>}
        </div>
        <div>
          <span className="ppLabel">Take-profit</span>
          <div className={`ppInput ${errors.tp ? "ppInvalid" : ""}`}>
            <span className="ppUnit">$</span>
            <input
              inputMode="decimal"
              autoComplete="off"
              aria-label="Take-profit price"
              placeholder="None"
              value={initial.tp}
              disabled={busy}
              onChange={(e) => onChange(initial.sl, e.target.value)}
            />
          </div>
          {errors.tp && <p className="ppFieldError">{errors.tp}</p>}
        </div>
        <div className="ppRulesButtons">
          <button type="submit" className="key primary sm ppPrimary" disabled={busy || unchanged || !!errors.sl || !!errors.tp}>
            Save
          </button>
          <button type="button" className="key sm ppSoft" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
      <p className="ppHint">
        Mark is {price(mark)}. Leave a field empty to remove it. Only you can see the new levels.
      </p>
    </form>
  );
}
