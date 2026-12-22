"use client";
// Private swap (and private stocks): an encrypted amount joins a batch that is traded on PancakeSwap about a
// minute later. The form sits on the left, the user's swaps and their live status on the right.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowDownUp, Check, CircleAlert, Clock, EyeOff, Info, LoaderCircle, Lock } from "lucide-react";
import {
  formatAmount,
  parseAmount,
  type Address,
  type Asset,
  type AssetSymbol,
  type Progress,
  type SignIntent,
  type Snap,
  type Step,
  type SwapPair,
  type SwapQuote,
  type SwapStatus,
  type SwapTicket,
} from "@snap/utils/mock";

import Dropdown from "../Dropdown";
import { tokens, usd } from "../data";
import { mask, useHideBalances } from "../privacy";
import { TokenIcon } from "../Icons";
import { coreMode, getSnap } from "../snap";
import { isCancel } from "../ConfirmSheet";
import { categoryOf, type AppViewProps } from "./catalog";

const STOCKS: AssetSymbol[] = ["NVDA", "TSLA"];
const TX_STEPS: Step[] = ["encrypting", "signing", "sending", "confirming"];
const STEP_LABEL: Record<Step, string> = {
  encrypting: "Hide the amount",
  signing: "Sign",
  sending: "Send to the batch",
  confirming: "Confirm on-chain",
  decrypting: "Decrypt",
  "waiting-batch": "Wait for the batch",
  "waiting-relay": "Wait for the relay",
  unwrapping: "Release tokens",
};
const FINISHED: SwapStatus["state"][] = ["claimed", "cancelled"];

const colorOf = (symbol: string) => tokens.find((t) => t.symbol === symbol)?.color ?? "#686a6e";
const plain = (e: unknown) => {
  const text = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return text || "Something went wrong. Try again.";
};
const fmt = (amount: bigint, digits = 6) => formatAmount(amount, 6, digits);
const ago = (at: number, now: number) => {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
};
const plainPrice = (n: number) =>
  n.toLocaleString("en-US", { maximumFractionDigits: n >= 100 ? 2 : n >= 1 ? 4 : 6 });

const CANCELLED = "Cancelled. Nothing was sent.";
const FEE_PAYER = "Paid by your main account, in BNB";
/** A calm, neutral message (a cancelled confirmation): swap.css has only the green and red kinds. */
const NOTE_STYLE = { background: "var(--soft)", color: "var(--muted)" } as const;

/** What joining a swap batch does, for the confirmation sheet. One signature: the encrypted deposit into the batch. */
function swapIntent(o: {
  from: AssetSymbol;
  to: AssetSymbol;
  amountIn: bigint;
  quote: SwapQuote | null;
  /** The confidential token paid with: the deposit must call it. */
  token?: Address;
  testOnly: boolean;
  live: boolean;
}): SignIntent {
  const pay = `${fmt(o.amountIn)} ${o.from}`;
  const get = o.quote ? `about ${fmt(o.quote.amountOut)} ${o.to}` : null;
  return {
    title: get ? `Swap ${pay} for ${get}` : `Swap ${pay} for ${o.to}`,
    rows: [
      { label: "You pay", value: `${pay}, from your private balance` },
      { label: "You get", value: get ? `${get[0]!.toUpperCase()}${get.slice(1)} (an estimate: the batch price decides)` : `${o.to}, at the batch price` },
      ...(o.quote ? [{ label: "Price", value: `1 ${o.from} = ${plainPrice(o.quote.price)} ${o.to}` }] : []),
      { label: "When", value: "In a batch traded on PancakeSwap about a minute from now" },
      {
        label: "Arrives",
        value: o.live ? "In your private balance. The SNAP! server collects it for you" : "In your private balance, once you claim it here",
      },
      { label: "If it can't trade", value: `The batch is cancelled and your ${o.from} comes back` },
      ...(o.testOnly ? [{ label: "Note", value: "NVDA and TSLA here are test tokens with no real value" }] : []),
    ],
    private: ["Your amount and what you get back", "Your private balances"],
    public: [
      `That your main address joined a ${o.from} to ${o.to} swap batch, and when`,
      "The batch total with noise added, and its trade on PancakeSwap",
    ],
    feePayer: FEE_PAYER,
    steps: [
      {
        label: "Join the batch",
        functionName: "confidentialTransferAndCall",
        ...(o.token ? { contract: o.token } : {}),
      },
    ],
  };
}

/** What claiming a swap's output (or its refund) does: one signature, to the batch contract. */
function claimIntent(ticket: SwapTicket, refund: boolean, batcher?: Address): SignIntent {
  const batch = `#${ticket.batchId.toString()}`;
  return {
    title: refund ? `Claim back your ${ticket.from}` : `Claim your ${ticket.to}`,
    rows: [
      { label: "Swap", value: `${fmt(ticket.amountIn)} ${ticket.from} to ${ticket.to}` },
      { label: "Batch", value: refund ? `${batch}, cancelled` : `${batch}, traded` },
      { label: "To", value: "Your private balance" },
    ],
    private: [refund ? `How much ${ticket.from} comes back` : `How much ${ticket.to} you get`],
    public: [`That your main address claimed from batch ${batch}, and when`],
    feePayer: FEE_PAYER,
    steps: [{ label: "Claim", functionName: "claim", ...(batcher ? { contract: batcher } : {}) }],
  };
}

function TokenDot({ symbol, size = 22 }: { symbol: string; size?: number }) {
  return <TokenIcon symbol={symbol} size={size} color={colorOf(symbol)} />;
}

interface Row {
  ticket: SwapTicket;
  status: SwapStatus;
}
interface LiveQuote extends SwapQuote {
  from: AssetSymbol;
  to: AssetSymbol;
  amountIn: bigint;
}

export default function SwapApp({ app, changed }: AppViewProps) {
  const stocks = app.id === "snap-stocks" || app.view === "stocks";
  const category = categoryOf(app);
  const { hidden } = useHideBalances();

  const [snap, setSnap] = useState<Snap | null>(null);
  const [loadError, setLoadError] = useState("");
  const [balances, setBalances] = useState<Partial<Record<AssetSymbol, bigint>> | null>(null);
  const [prices, setPrices] = useState<Partial<Record<AssetSymbol, number>>>({});

  const [from, setFrom] = useState<AssetSymbol>("USDC");
  const [to, setTo] = useState<AssetSymbol>(stocks ? "NVDA" : "BNB");
  const [amount, setAmount] = useState("");

  const [quote, setQuote] = useState<LiveQuote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteError, setQuoteError] = useState("");

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [seen, setSeen] = useState<Step[]>([]);
  const [message, setMessage] = useState<{ kind: "ok" | "error" | "note"; text: string } | null>(null);

  const [rows, setRows] = useState<Row[] | null>(null);
  const [historyError, setHistoryError] = useState("");
  const [historyNote, setHistoryNote] = useState("");
  const [claiming, setClaiming] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const alive = useRef(true);
  const changedRef = useRef(changed);
  changedRef.current = changed;
  /** Statuses that can no longer change, so they are not asked for again. */
  const finalStatus = useRef(new Map<string, SwapStatus>());
  const lastState = useRef(new Map<string, SwapStatus["state"]>());

  const allowed = useCallback(
    (p: { from: AssetSymbol; to: AssetSymbol }) => !stocks || STOCKS.includes(p.from) || STOCKS.includes(p.to),
    [stocks],
  );
  const pairs: SwapPair[] = useMemo(() => (snap ? snap.swaps.pairs().filter(allowed) : []), [snap, allowed]);
  const assets: Asset[] = useMemo(() => (snap ? snap.balances.assets() : []), [snap]);
  const nameOf = (symbol: AssetSymbol) => assets.find((a) => a.symbol === symbol)?.name ?? symbol;
  const testOnly = (symbol: AssetSymbol) => assets.find((a) => a.symbol === symbol)?.testOnly ?? false;

  // ---------------------------------------------------------------- loading
  const refreshBalances = useCallback(async () => {
    const s = await getSnap();
    const [list, p] = await Promise.all([s.balances.private(), s.balances.prices()]);
    if (!alive.current) return;
    setBalances(Object.fromEntries(list.map((b) => [b.asset, b.amount])));
    setPrices(p);
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      const s = await getSnap();
      const tickets = (await s.swaps.history()).filter(allowed);
      const statuses = await Promise.all(
        tickets.map(async (t) => finalStatus.current.get(t.id) ?? (await s.swaps.status(t))),
      );
      if (!alive.current) return;
      let arrived = false;
      tickets.forEach((t, i) => {
        const st = statuses[i]!;
        const before = lastState.current.get(t.id);
        if (before && before !== st.state && (st.state === "claimed" || st.state === "cancelled")) arrived = true;
        lastState.current.set(t.id, st.state);
        if (FINISHED.includes(st.state)) finalStatus.current.set(t.id, st);
      });
      setRows(tickets.map((ticket, i) => ({ ticket, status: statuses[i]! })));
      setHistoryError("");
      if (arrived) {
        changedRef.current();
        void refreshBalances();
      }
    } catch (e) {
      if (alive.current) setHistoryError(plain(e));
    }
  }, [allowed, refreshBalances]);

  useEffect(() => {
    alive.current = true;
    getSnap()
      .then((s) => {
        if (!alive.current) return;
        setSnap(s);
        void refreshBalances();
        void loadHistory();
      })
      .catch((e) => alive.current && setLoadError(plain(e)));
    const tick = setInterval(() => setNow(Date.now()), 20_000);
    return () => {
      alive.current = false;
      clearInterval(tick);
    };
  }, [refreshBalances, loadHistory]);

  // Poll every 3 s while any swap is still on its way.
  const unfinished = rows?.some((r) => !FINISHED.includes(r.status.state)) ?? false;
  useEffect(() => {
    if (!unfinished) return;
    const t = setInterval(() => void loadHistory(), 3_000);
    return () => clearInterval(t);
  }, [unfinished, loadHistory]);

  // ---------------------------------------------------------------- the pair
  const fromOptions = useMemo(() => [...new Set(pairs.map((p) => p.from))], [pairs]);
  const toOptions = useMemo(() => pairs.filter((p) => p.from === from).map((p) => p.to), [pairs, from]);
  const hasPair = (a: AssetSymbol, b: AssetSymbol) => pairs.some((p) => p.from === a && p.to === b);

  // Keep the pair valid once the pairs are known.
  useEffect(() => {
    if (!pairs.length || hasPair(from, to)) return;
    const first = pairs.find((p) => p.from === from) ?? pairs[0]!;
    setFrom(first.from);
    setTo(first.to);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairs]);

  function pickFrom(next: AssetSymbol) {
    setMessage(null);
    if (next === to && hasPair(next, from)) {
      setTo(from);
    } else if (!hasPair(next, to)) {
      const first = pairs.find((p) => p.from === next);
      if (first) setTo(first.to);
    }
    setFrom(next);
  }

  // ---------------------------------------------------------------- amount and quote
  let parsed: bigint | null = null;
  let amountError = "";
  if (amount.trim()) {
    try {
      parsed = parseAmount(amount);
      if (parsed === 0n) parsed = null;
    } catch (e) {
      amountError = plain(e);
    }
  }
  const balance = balances?.[from];
  const tooMuch = parsed !== null && balance !== undefined && parsed > balance;

  useEffect(() => {
    if (!snap || parsed === null) {
      setQuote(null);
      setQuoteError("");
      setQuoting(false);
      return;
    }
    let live = true;
    const amountIn = parsed;
    const run = async (first: boolean) => {
      if (first) setQuoting(true);
      try {
        const q = await snap.swaps.quote(from, to, amountIn);
        if (live) {
          setQuote({ ...q, from, to, amountIn });
          setQuoteError("");
        }
      } catch (e) {
        if (live) setQuoteError(plain(e));
      } finally {
        if (live && first) setQuoting(false);
      }
    };
    const debounce = setTimeout(() => void run(true), 350);
    const refresh = setInterval(() => void run(false), 12_000);
    return () => {
      live = false;
      clearTimeout(debounce);
      clearInterval(refresh);
    };
  }, [snap, from, to, parsed]);

  const current = quote && quote.from === from && quote.to === to && quote.amountIn === parsed ? quote : null;

  function flip() {
    if (!hasPair(to, from)) return;
    setMessage(null);
    if (current) setAmount(fmt(current.amountOut).replace(/,/g, ""));
    setFrom(to);
    setTo(from);
  }

  // ---------------------------------------------------------------- the swap
  async function submit() {
    if (!snap || parsed === null || running) return;
    setRunning(true);
    setMessage(null);
    setProgress(null);
    setSeen([]);
    const intent = swapIntent({
      from,
      to,
      amountIn: parsed,
      quote: current,
      token: assets.find((a) => a.symbol === from)?.confidential,
      testOnly: testOnly(from) || testOnly(to),
      live: coreMode() === "live",
    });
    try {
      const ticket = await snap.swaps.swap(from, to, parsed, {
        intent,
        onProgress: (p) => {
          if (!alive.current) return;
          setProgress(p);
          setSeen((s) => (s.includes(p.step) ? s : [...s, p.step]));
        },
      });
      if (!alive.current) return;
      lastState.current.set(ticket.id, "pending");
      setAmount("");
      setMessage({
        kind: "ok",
        text: `You joined batch #${ticket.batchId}. It trades in about a minute; follow it under Your swaps.`,
      });
      changedRef.current();
      void refreshBalances();
      void loadHistory();
    } catch (e) {
      // Cancelled in the confirmation sheet: nothing went out, and the form keeps the amount to try again.
      if (alive.current) setMessage(isCancel(e) ? { kind: "note", text: CANCELLED } : { kind: "error", text: plain(e) });
      void refreshBalances();
    } finally {
      if (alive.current) {
        setRunning(false);
        setProgress(null);
      }
    }
  }

  async function claim(ticket: SwapTicket, refund: boolean) {
    if (!snap) return;
    setClaiming(ticket.id);
    setHistoryNote("");
    // The history can hold pairs this view filters out, so look the batch contract up among all pairs.
    const batcher = snap.swaps.pairs().find((p) => p.from === ticket.from && p.to === ticket.to)?.batcher;
    try {
      await snap.swaps.claim(ticket, { intent: claimIntent(ticket, refund, batcher) });
      changedRef.current();
      void refreshBalances();
      void loadHistory();
    } catch (e) {
      if (!alive.current) return;
      if (isCancel(e)) setHistoryNote(CANCELLED);
      else setHistoryError(plain(e));
    } finally {
      if (alive.current) setClaiming(null);
    }
  }

  const steps = [...TX_STEPS, ...seen.filter((s) => !TX_STEPS.includes(s))];
  const at = progress ? steps.indexOf(progress.step) : -1;

  const label = running
    ? "Swapping privately…"
    : !snap
      ? "Loading…"
      : amountError
        ? amountError
        : parsed === null
          ? "Enter an amount"
          : tooMuch
            ? `Not enough private ${from}`
            : current && !current.fresh
              ? "Price is stale, try shortly"
              : "Swap privately";
  const ready = !!snap && !running && parsed !== null && !tooMuch && !amountError && !(current && !current.fresh);

  const balanceText = (symbol: AssetSymbol) => {
    const b = balances?.[symbol];
    return b === undefined ? "…" : mask(hidden, `${fmt(b, 4)} ${symbol}`);
  };
  const usdOf = (symbol: AssetSymbol, amt: bigint | null) =>
    amt === null || prices[symbol] === undefined ? null : usd((Number(amt) / 1e6) * prices[symbol]!);

  const title = stocks ? "Private stocks" : "Private swap";
  const inProgress = rows?.filter((r) => !FINISHED.includes(r.status.state)).length ?? 0;

  return (
    <div className="swApp">
      <header className="swHead">
        <svg className="swMark" viewBox="0 0 80 80" aria-hidden style={{ background: category.background }}>
          <path fill={category.ink} fillRule="evenodd" d={category.mark} />
        </svg>
        <div className="swTitle">
          <h1>{title}</h1>
          <span>
            {stocks
              ? "Buy and sell tokenized NVDA and TSLA without showing how much."
              : "Swap in private batches. Nobody sees your amount."}
          </span>
        </div>
        <div className="swBadges">
          <span className="swBadge">{app.network}</span>
          {stocks && <span className="swBadge warn">Test tokens</span>}
        </div>
      </header>

      {loadError && (
        <div className="swAlert error">
          <CircleAlert size={16} /> The wallet didn&apos;t start: {loadError}
        </div>
      )}

      <div className="swGrid">
        {/* ------------------------------------------------------------ the form */}
        <section className="swCard swForm" aria-label="Swap form">
          <div className="swBox">
            <div className="swBoxTop">
              <span className="swLabel">You pay</span>
              <span className="swBal">
                <span className="swBalLabel">Private balance</span> <b>{balanceText(from)}</b>
                <button
                  type="button"
                  className="swMax"
                  disabled={!balance || running}
                  onClick={() => {
                    setMessage(null);
                    if (balance !== undefined) setAmount(fmt(balance).replace(/,/g, ""));
                  }}
                >
                  Max
                </button>
              </span>
            </div>
            <div className="swBoxMain">
              <input
                className="swAmount"
                inputMode="decimal"
                autoComplete="off"
                placeholder="0"
                aria-label={`Amount of ${from} to swap`}
                aria-invalid={!!amountError || tooMuch}
                value={amount}
                disabled={running}
                onChange={(e) => {
                  setMessage(null);
                  setAmount(e.target.value.replace(/[^\d.,]/g, ""));
                }}
              />
              <Dropdown
                className="swToken"
                align="right"
                ariaLabel="Asset to pay with"
                value={from}
                onChange={(v) => pickFrom(v as AssetSymbol)}
                options={fromOptions.map((s) => ({
                  value: s,
                  label: `${nameOf(s)} (${s})`,
                  swatch: colorOf(s),
                  hint: balances?.[s] === undefined ? undefined : mask(hidden, fmt(balances[s]!, 4)),
                }))}
              >
                <TokenDot symbol={from} />
                <span>{from}</span>
              </Dropdown>
            </div>
            <div className="swBoxFoot">
              <span>{usdOf(from, parsed) ?? "\u00a0"}</span>
              {(amountError || tooMuch) && <span className="swBad">{amountError || `More than your private ${from}`}</span>}
            </div>
          </div>

          <div className="swFlipRow">
            <button
              type="button"
              className="swFlip"
              aria-label="Swap the two assets"
              title="Swap the two assets"
              disabled={running || !hasPair(to, from)}
              onClick={flip}
            >
              <ArrowDownUp size={16} />
            </button>
          </div>

          <div className="swBox">
            <div className="swBoxTop">
              <span className="swLabel">You receive</span>
              <span className="swBal">
                <span className="swBalLabel">Private balance</span> <b>{balanceText(to)}</b>
              </span>
            </div>
            <div className="swBoxMain">
              <output className={`swAmount swOut ${quoting ? "loading" : ""}`} aria-live="polite">
                {current ? fmt(current.amountOut) : quoting ? "…" : "0"}
              </output>
              <Dropdown
                className="swToken"
                align="right"
                ariaLabel="Asset to receive"
                value={to}
                onChange={(v) => {
                  setMessage(null);
                  setTo(v as AssetSymbol);
                }}
                options={toOptions.map((s) => ({
                  value: s,
                  label: `${nameOf(s)} (${s})`,
                  swatch: colorOf(s),
                  hint: testOnly(s) ? "Test token" : undefined,
                }))}
              >
                <TokenDot symbol={to} />
                <span>{to}</span>
              </Dropdown>
            </div>
            <div className="swBoxFoot">
              <span>{current ? `≈ ${usdOf(to, current.amountOut)}` : "\u00a0"}</span>
              <span>Estimate. The batch price decides.</span>
            </div>
          </div>

          <dl className="swQuote">
            <div>
              <dt>Price</dt>
              <dd>{current ? `1 ${from} = ${plainPrice(current.price)} ${to}` : prices[from] && prices[to] ? `1 ${from} = ${plainPrice(prices[from]! / prices[to]!)} ${to}` : "…"}</dd>
            </div>
            <div>
              <dt>Oracle price</dt>
              <dd>
                {quoteError ? (
                  <span className="swBad">{quoteError}</span>
                ) : current ? (
                  current.fresh ? (
                    <span className="swFresh">
                      <i /> Fresh
                    </span>
                  ) : (
                    <span className="swBad">Stale: this batch would be cancelled</span>
                  )
                ) : (
                  <span className="swMuted">{quoting ? "Checking…" : "Shown with a quote"}</span>
                )}
              </dd>
            </div>
            <div>
              <dt>Trades</dt>
              <dd>In about a minute, on PancakeSwap</dd>
            </div>
          </dl>

          <div className="swNote">
            <Lock size={15} />
            <span>
              Your amount stays hidden; it joins a batch traded on PancakeSwap about a minute later. Only the batch
              total, plus noise, is public.
            </span>
          </div>

          <button type="button" className="swPrimary" disabled={!ready} onClick={() => void submit()}>
            {running && <LoaderCircle size={18} className="swSpin" />}
            {label}
          </button>

          {running && (
            <ol className="swSteps" aria-live="polite">
              {steps.map((s, i) => {
                const state = i < at ? "done" : i === at ? "now" : "next";
                return (
                  <li key={s} data-state={state}>
                    <i>{state === "done" ? <Check size={12} strokeWidth={3} /> : state === "now" ? <LoaderCircle size={12} className="swSpin" /> : null}</i>
                    <div>
                      <span>{STEP_LABEL[s]}</span>
                      {state === "now" && progress?.detail && <small>{progress.detail}</small>}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}

          {message && (
            <div
              className={`swAlert ${message.kind}`}
              role={message.kind === "error" ? "alert" : "status"}
              style={message.kind === "note" ? NOTE_STYLE : undefined}
            >
              {message.kind === "ok" ? <Check size={16} /> : message.kind === "note" ? <Info size={16} /> : <CircleAlert size={16} />}
              <span>{message.text}</span>
            </div>
          )}
        </section>

        {/* ------------------------------------------------------------ history */}
        <section className="swCard swHistory" aria-label="Your swaps">
          <div className="swHistHead">
            <h2>Your swaps</h2>
            {inProgress > 0 && (
              <span className="swLive">
                <i /> {inProgress} in progress
              </span>
            )}
          </div>

          {historyError && (
            <div className="swAlert error">
              <CircleAlert size={16} /> <span>{historyError}</span>
            </div>
          )}
          {historyNote && (
            <div className="swAlert" role="status" style={NOTE_STYLE}>
              <Info size={16} /> <span>{historyNote}</span>
            </div>
          )}

          {rows === null ? (
            <div className="swEmpty">Loading your swaps…</div>
          ) : rows.length === 0 ? (
            <div className="swEmpty">
              <Clock size={20} />
              <b>No swaps yet</b>
              <span>Each swap you make shows here, from joining a batch to the tokens arriving.</span>
            </div>
          ) : (
            <ul className="swTickets">
              {rows.map(({ ticket, status }) => (
                <TicketRow
                  key={ticket.id}
                  ticket={ticket}
                  status={status}
                  hidden={hidden}
                  now={now}
                  claiming={claiming === ticket.id}
                  claim={() => void claim(ticket, status.state === "cancelled")}
                />
              ))}
            </ul>
          )}

          <div className="swPublic">
            <h3>
              <EyeOff size={14} /> What others can see
            </h3>
            <ul>
              <li>
                <span>Your amount, what you get back, your balances</span>
                <b className="priv">Hidden</b>
              </li>
              <li>
                <span>That your address joined a batch</span>
                <b>Public</b>
              </li>
              <li>
                <span>The batch total, with noise added</span>
                <b>Public</b>
              </li>
            </ul>
          </div>
        </section>
      </div>
    </div>
  );
}

const STATE_TEXT: Record<SwapStatus["state"], string> = {
  pending: "Waiting for batch",
  dispatched: "Trading",
  settled: "Ready to claim",
  claimed: "Received",
  cancelled: "Cancelled",
};

function TicketRow({
  ticket,
  status,
  hidden,
  now,
  claiming,
  claim,
}: {
  ticket: SwapTicket;
  status: SwapStatus;
  hidden: boolean;
  now: number;
  claiming: boolean;
  claim: () => void;
}) {
  const s = status.state;
  const cancelled = s === "cancelled";
  // Live, the backend claims settled batches for everyone; only the demo needs a Claim button.
  const auto = coreMode() === "live";
  // Three stages: queued, traded, received. The index of the stage in progress (3 when all are done).
  const reached = s === "pending" ? 1 : s === "dispatched" ? 2 : s === "settled" ? 2 : s === "claimed" ? 3 : 1;
  const stages = cancelled ? ["Queued", "Cancelled", "Refunded"] : ["Queued", "Traded", "Received"];

  return (
    <li className="swTicket" data-state={s}>
      <div className="swTicketTop">
        <span className="swPair" aria-hidden>
          <TokenDot symbol={ticket.from} size={26} />
          <TokenDot symbol={ticket.to} size={26} />
        </span>
        <div className="swTicketText">
          <span className="swTicketTitle">
            {mask(hidden, fmt(ticket.amountIn, 4))} {ticket.from} <ArrowDown size={13} className="swArrow" /> {ticket.to}
          </span>
          <small>
            Batch #{ticket.batchId.toString()} · {ago(ticket.createdAt, now)}
          </small>
        </div>
        <span className={`swState ${s}`}>
          {!FINISHED.includes(s) && (s !== "settled" || auto) && <LoaderCircle size={12} className="swSpin" />}
          {auto && s === "settled" ? "Arriving" : STATE_TEXT[s]}
        </span>
      </div>

      <ol className={`swTrack ${cancelled ? "cancelled" : ""}`}>
        {stages.map((name, i) => {
          const state = cancelled ? (i === 0 ? "done" : i === 1 ? "bad" : "next") : i < reached ? "done" : i === reached ? "now" : "next";
          return (
            <li key={name} data-state={state}>
              <i />
              <span>{name}</span>
            </li>
          );
        })}
      </ol>

      <div className="swTicketFoot">
        {s === "claimed" && status.amountOut !== undefined ? (
          <span>
            You got <b>{mask(hidden, `${fmt(status.amountOut, 6)} ${ticket.to}`)}</b>
          </span>
        ) : s === "pending" ? (
          <span>Your amount is in the batch. It trades in about a minute.</span>
        ) : s === "dispatched" ? (
          <span>The batch is trading on PancakeSwap. Your share arrives next.</span>
        ) : s === "settled" ? (
          <span>{auto ? "Traded. Your share is on its way into your private balance." : "Traded. Claim to move your share into your private balance."}</span>
        ) : (
          <span>The price went stale, so the batch didn&apos;t trade. Your {ticket.from} comes back.</span>
        )}
        {status.batchTotal !== undefined && (
          <span className="swMuted">
            Public batch total {mask(hidden, `${fmt(status.batchTotal, 2)} ${ticket.from}`)}
          </span>
        )}
        {!auto && (s === "settled" || s === "cancelled") && (
          <button type="button" className="swClaim" disabled={claiming} onClick={claim}>
            {claiming && <LoaderCircle size={14} className="swSpin" />}
            {s === "settled" ? "Claim" : "Claim refund"}
          </button>
        )}
      </div>
    </li>
  );
}
