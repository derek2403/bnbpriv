"use client";
// SNAP! markets: native prediction markets. You stake on every outcome at once, with an encrypted zero on all
// but your choice, so neither your side nor your amount is visible on-chain. Pool totals stay hidden until the
// market settles.
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Check, CircleCheck, Clock, Info, LoaderCircle, Lock, ShieldCheck, Trophy } from "lucide-react";
import { formatAmount, parseAmount, type Position, type PredictionMarket, type SignIntent, type Step } from "@snap/utils/mock";

import { isCancel } from "../ConfirmSheet";
import { coreMode, getSnap } from "../snap";
import TxLink from "../TxLink";
import { pollEvery, startPoll } from "./pacing";
import { usd } from "../data";
import { mask, useHideBalances } from "../privacy";
import { categoryOf, type AppViewProps } from "./catalog";
import { errorText } from "../errors";
import { mainFeePayer } from "../gas";

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Markets and stakes change slowly (each read also decrypts your stakes through the mixnet). */
const POLL_MS = 30_000;

type Status = "open" | "closed" | "resolved";
type Filter = "all" | "open" | "settled";

// A cancelled market takes no stakes, whenever it was meant to close: it shows as closed, with its refund note.
const statusOf = (m: PredictionMarket, now: number): Status =>
  m.winner !== undefined ? "resolved" : m.status === "cancelled" || m.closesAt <= now ? "closed" : "open";

/** "40 days", "5 hours", "12 minutes". */
function span(ms: number) {
  const abs = Math.abs(ms);
  const [n, unit] = abs >= DAY ? [Math.round(abs / DAY), "day"] : abs >= HOUR ? [Math.round(abs / HOUR), "hour"] : [Math.max(1, Math.round(abs / 60_000)), "minute"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}
const closesText = (m: PredictionMarket, now: number) =>
  m.closesAt > now ? `Closes in ${span(m.closesAt - now)}` : `Closed ${span(now - m.closesAt)} ago`;
const dateText = (at: number) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** Colour for an outcome: green for Yes, red for No, ink for anything else. */
const tone = (label: string) => (/^yes$/i.test(label) ? "yes" : /^no$/i.test(label) ? "no" : "other");

const stepLabels: Record<Step, string> = {
  encrypting: "Hiding your side and amount",
  signing: "Signing",
  sending: "Sending",
  confirming: "Confirming on BNB testnet",
  decrypting: "Decrypting your payout",
  "waiting-batch": "Waiting for the batch",
  "waiting-relay": "Waiting in the relay",
  unwrapping: "Releasing tokens",
};
const plannedSteps: Step[] = ["encrypting", "signing", "sending", "confirming"];

interface Action {
  kind: "stake" | "claim";
  marketId: number;
  step?: Step;
  detail?: string;
  /** Sent, not confirmed yet: its transaction. */
  hash?: string;
  seen: Step[];
}

interface Done {
  marketId: number;
  kind: "stake" | "claim";
  staked?: bigint;
  side?: string;
  /** Its transactions, for the BscScan links. */
  hashes: string[];
}

const CANCELLED = "Cancelled. Nothing was sent.";

/**
 * What a stake does, for the confirmation sheet. The first stake also lets the markets contract take private USDC
 * (an operator approval, one year): both signatures are confirmed together, before the slow encryption.
 */
function stakeIntent(m: PredictionMarket, side: string, amount: bigint): SignIntent {
  const usdc = `${formatAmount(amount, 6, 2)} USDC`;
  return {
    title: `Stake ${usdc} on ${side}`,
    rows: [
      { label: "Market", value: m.question },
      { label: "Your pick", value: side },
      { label: "Amount", value: `${usdc}, from your private balance` },
      { label: "Closes", value: dateText(m.closesAt) },
      { label: "If it wins", value: "You share the pool, less a 1% fee, in proportion to your stake (no fee if nobody backed the winner)" },
    ],
    private: [
      "Your pick and your amount: you stake on every outcome, with zero on all but yours",
      "Your payout, later",
    ],
    public: [
      "That your main address staked in this market, and when",
      "Each outcome's total, once the market settles (all stakes added up, not yours alone)",
      "First stake only: that your main address lets SNAP! markets take private USDC for stakes, for a year",
    ],
    feePayer: mainFeePayer(),
    steps: [
      { label: "Allow stakes", functionName: "setOperator", optional: true },
      { label: "Stake", functionName: "stake" },
    ],
  };
}

/** What claiming a settled market does: one signature; the payout (or refund) goes to the private balance. */
function claimIntent(m: PredictionMarket): SignIntent {
  const winner = m.winner === undefined ? null : m.outcomes[m.winner];
  return {
    title: "Claim your payout",
    rows: [
      { label: "Market", value: m.question },
      ...(winner ? [{ label: "Result", value: `${winner} won` }] : []),
      { label: "To", value: "Your private USDC balance" },
    ],
    private: [
      "How much you get back",
      "Whether you won: the SNAP! server claims for every staker, so a claim says nothing about how you did",
    ],
    public: ["That your main address claimed from this market, and when"],
    feePayer: mainFeePayer(),
    steps: [{ label: "Claim", functionName: "claim" }],
  };
}

const plain = (e: unknown) => errorText(e);

export default function MarketsApp({ app, changed }: AppViewProps) {
  const { hidden } = useHideBalances();
  const category = categoryOf(app);

  const [markets, setMarkets] = useState<PredictionMarket[] | null>(null);
  const [positions, setPositions] = useState<Position[] | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const [filter, setFilter] = useState<Filter>("all");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [outcome, setOutcome] = useState<number | null>(null);
  const [amount, setAmount] = useState("");
  const [action, setAction] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** A calm note, e.g. after a cancelled confirmation. */
  const [notice, setNotice] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const [claimed, setClaimed] = useState<number[]>([]);

  const alive = useRef(true);
  const panel = useRef<HTMLElement>(null);

  /** The markets and your stakes; the private balance (a decryption) only when asked: on open and after an action. */
  const refresh = useCallback(async (withBalance = true) => {
    try {
      const snap = await getSnap();
      const [list, mine, balances] = await Promise.all([snap.markets.list(), snap.markets.positions(), withBalance ? snap.balances.private() : null]);
      if (!alive.current) return;
      setMarkets(list);
      setPositions(mine);
      if (balances) setBalance(balances.find((b) => b.asset === "USDC")?.amount ?? 0n);
      setNow(Date.now());
      setLoadError(null);
    } catch (e) {
      if (alive.current) setLoadError(plain(e));
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void refresh();
    // One read at a time, only while visible (apps/pacing.ts).
    const stop = startPoll(() => refresh(false), pollEvery(POLL_MS), { immediate: false });
    return () => {
      alive.current = false;
      stop();
    };
  }, [refresh]);

  // Start on the first open market.
  useEffect(() => {
    if (selectedId !== null || !markets) return;
    const first = markets.find((m) => statusOf(m, now) === "open") ?? markets[0];
    if (first) setSelectedId(first.id);
  }, [markets, now, selectedId]);

  function select(id: number) {
    if (action) return;
    if (id !== selectedId) {
      setSelectedId(id);
      setOutcome(null);
      setError(null);
      setNotice(null);
      setDone(null);
    }
    requestAnimationFrame(() => panel.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  }

  const selected = markets?.find((m) => m.id === selectedId) ?? null;
  const stakesIn = (m: PredictionMarket) => positions?.filter((p) => p.market === m.question) ?? [];
  const busy = action !== null;

  const progress = (p: { step: Step; detail?: string; hash?: string }) =>
    setAction((a) => a && { ...a, step: p.step, detail: p.detail, hash: p.hash ?? a.hash, seen: a.seen.includes(p.step) ? a.seen : [...a.seen, p.step] });
  /** The progress callback, also keeping every transaction sent in `sent` (an operator approval may come before the stake). */
  const tracked = (sent: string[]) => (p: { step: Step; detail?: string; hash?: string }) => {
    if (p.hash) sent.push(p.hash);
    progress(p);
  };

  // Live check of the amount typed.
  let parsed: bigint | null = null;
  let amountError: string | null = null;
  if (amount.trim()) {
    try {
      parsed = parseAmount(amount);
      if (parsed <= 0n) amountError = "Enter an amount above zero";
      else if (balance !== null && parsed > balance) amountError = "That's more than your private USDC";
    } catch (e) {
      amountError = plain(e);
    }
  }

  async function stake() {
    if (!selected || outcome === null || parsed === null || amountError) return;
    const market = selected;
    const side = market.outcomes[outcome] ?? "";
    const staked = parsed;
    setError(null);
    setNotice(null);
    setDone(null);
    setAction({ kind: "stake", marketId: market.id, seen: [] });
    try {
      const snap = await getSnap();
      const sent: string[] = [];
      const r = await snap.markets.stake(market.id, outcome, staked, { onProgress: tracked(sent), intent: stakeIntent(market, side, staked) });
      changed();
      if (alive.current) {
        setDone({ marketId: market.id, kind: "stake", staked, side, hashes: [...sent, r.hash] });
        setAmount("");
        setOutcome(null);
      }
    } catch (e) {
      // Cancelled in the confirmation sheet: nothing went out; the pick and amount stay, ready to try again.
      if (alive.current) {
        if (isCancel(e)) setNotice(CANCELLED);
        else setError(plain(e));
      }
    } finally {
      if (alive.current) setAction(null);
      refresh();
    }
  }

  async function claim() {
    if (!selected) return;
    const market = selected;
    setError(null);
    setNotice(null);
    setDone(null);
    setAction({ kind: "claim", marketId: market.id, seen: [] });
    try {
      const snap = await getSnap();
      const sent: string[] = [];
      const r = await snap.markets.claim(market.id, { onProgress: tracked(sent), intent: claimIntent(market) });
      changed();
      if (alive.current) {
        setClaimed((c) => [...c, market.id]);
        setDone({ marketId: market.id, kind: "claim", hashes: [...sent, r.hash] });
      }
    } catch (e) {
      if (alive.current) {
        if (isCancel(e)) setNotice(CANCELLED);
        else setError(plain(e));
      }
    } finally {
      if (alive.current) setAction(null);
      refresh();
    }
  }

  const counts = {
    all: markets?.length ?? 0,
    open: markets?.filter((m) => statusOf(m, now) === "open").length ?? 0,
    settled: markets?.filter((m) => statusOf(m, now) !== "open").length ?? 0,
  };
  const shown = (markets ?? []).filter((m) => filter === "all" || (filter === "open") === (statusOf(m, now) === "open"));
  const totalStaked = positions?.reduce((t, p) => t + p.sizeUsd, 0) ?? 0;

  return (
    <div className="pm">
      <header className="pmHead">
        <span className="pmMark" style={{ background: category.background }} aria-hidden>
          <svg viewBox="0 0 80 80" width="26" height="26">
            <path fill={category.ink} fillRule="evenodd" d={category.mark} />
          </svg>
        </span>
        <div className="pmTitle">
          <h1>{app.name}</h1>
          <p>Stake on outcomes. Your side and size stay hidden until the market settles.</p>
        </div>
        <span className="pmNet">{app.network}</span>
      </header>

      <div className="pmGrid">
        <section className="pmMain" aria-label="Markets">
          <div className="pmBar">
            <h2>Markets</h2>
            <div className="seg pmChips" role="tablist" aria-label="Show markets">
              {(["all", "open", "settled"] as const).map((f) => (
                <button key={f} type="button" role="tab" aria-selected={filter === f} onClick={() => setFilter(f)}>
                  {f === "all" ? "All" : f === "open" ? "Open" : "Settled"}
                  <span>{counts[f]}</span>
                </button>
              ))}
            </div>
          </div>

          {loadError && !markets && (
            <p className="pmNotice error">
              <AlertCircle size={16} /> Couldn&apos;t load markets: {loadError}
            </p>
          )}
          {!markets && !loadError && (
            <div className="pmList" aria-busy>
              {[0, 1, 2].map((i) => (
                <div key={i} className="pmCard pmSkeleton" />
              ))}
            </div>
          )}
          {markets && shown.length === 0 && <p className="pmEmpty">No markets here right now.</p>}

          <div className="pmList">
            {shown.map((m) => {
              const status = statusOf(m, now);
              const mine = stakesIn(m);
              const known = m.totals.filter((t): t is bigint => t !== null);
              const pool = known.reduce((a, b) => a + b, 0n);
              return (
                <button
                  key={m.id}
                  type="button"
                  className={`pmCard ${status}`}
                  aria-pressed={m.id === selectedId}
                  disabled={busy && m.id !== selectedId}
                  onClick={() => select(m.id)}
                >
                  <span className="pmCardTop">
                    <span className={`pmStatus ${status}`}>
                      {status === "open" ? "Open" : status === "closed" ? (m.status === "cancelled" ? "Cancelled" : "Closed") : `${m.status === "resolved" ? "Result" : "Settled"}: ${m.outcomes[m.winner!] ?? "?"} won`}
                    </span>
                    {mine.length > 0 && <span className="pmYours">You staked</span>}
                    <time className="pmWhen" dateTime={new Date(m.closesAt).toISOString()} title={dateText(m.closesAt)}>
                      <Clock size={13} /> {closesText(m, now)}
                    </time>
                  </span>
                  <span className="pmQuestion">{m.question}</span>
                  <span className="pmOutcomes">
                    {m.outcomes.map((o, i) => {
                      const total = m.totals[i] ?? null;
                      const share = total !== null && pool > 0n ? Number((total * 10_000n) / pool) / 100 : null;
                      const won = m.winner === i;
                      return (
                        <span key={o} className={`pmOutcome ${tone(o)} ${won ? "won" : ""} ${m.winner !== undefined && !won ? "lost" : ""}`}>
                          <span className="pmOutcomeName">
                            {won && <Trophy size={13} />}
                            {o}
                            {share !== null && <em>{share.toFixed(1)}%</em>}
                          </span>
                          {total !== null ? (
                            <>
                              <span className="pmOutcomeTotal">{formatAmount(total, 6, 0)} USDC</span>
                              <span className="pmShareBar">
                                <i style={{ width: `${share ?? 0}%` }} />
                              </span>
                            </>
                          ) : (
                            <span className="pmHiddenTotal">
                              <Lock size={12} /> Hidden until it settles
                            </span>
                          )}
                        </span>
                      );
                    })}
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        <aside className="pmSide">
          <section className="plate pmPanel" ref={panel} aria-label="Stake">
            {!selected ? (
              <p className="pmEmpty">{markets ? "Pick a market to stake." : "Loading…"}</p>
            ) : (
              <MarketPanel
                market={selected}
                status={statusOf(selected, now)}
                now={now}
                hidden={hidden}
                balance={balance}
                outcome={outcome}
                setOutcome={setOutcome}
                amount={amount}
                setAmount={(v) => {
                  setAmount(v);
                  setError(null);
                  setNotice(null);
                }}
                amountError={amountError}
                action={action?.marketId === selected.id ? action : null}
                busy={busy}
                error={error}
                notice={notice}
                done={done?.marketId === selected.id ? done : null}
                claimed={claimed.includes(selected.id)}
                onStake={stake}
                onClaim={claim}
              />
            )}
          </section>

          <section className="plate pmStakes" aria-label="Your stakes">
            <div className="pmBar">
              <h2>Your stakes</h2>
              {positions && positions.length > 0 && <span className="pmTotal">{mask(hidden, usd(totalStaked))}</span>}
            </div>
            <p className="pmSub">
              <ShieldCheck size={14} /> Only you can see these.
            </p>
            {!positions && <p className="pmEmpty">Loading…</p>}
            {positions && positions.length === 0 && <p className="pmEmpty">No stakes yet. Pick a market to start.</p>}
            {positions && positions.length > 0 && (
              <ul className="pmStakeList">
                {positions.map((p) => {
                  const m = markets?.find((x) => x.question === p.market);
                  const side = p.side ? p.side[0]!.toUpperCase() + p.side.slice(1) : "";
                  const status = m ? statusOf(m, now) : null;
                  const result =
                    m && status === "resolved" ? (m.outcomes[m.winner!]?.toLowerCase() === p.side ? "Won" : "Lost") : status === "open" ? "Open" : status === "closed" ? "Closed" : null;
                  return (
                    <li key={p.id}>
                      <button type="button" className="pmStake" disabled={!m || busy} onClick={() => m && select(m.id)}>
                        <span className="pmStakeMarket">{p.market}</span>
                        <span className="pmStakeMeta">
                          <span className={`pmSidePill ${tone(side)}`}>{side}</span>
                          {result && <span className={`pmResult ${result.toLowerCase()}`}>{result}</span>}
                        </span>
                        <span className="pmStakeSize">{mask(hidden, usd(p.sizeUsd))}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}

function MarketPanel({
  market,
  status,
  now,
  hidden,
  balance,
  outcome,
  setOutcome,
  amount,
  setAmount,
  amountError,
  action,
  busy,
  error,
  notice,
  done,
  claimed,
  onStake,
  onClaim,
}: {
  market: PredictionMarket;
  status: Status;
  now: number;
  hidden: boolean;
  balance: bigint | null;
  outcome: number | null;
  setOutcome: (i: number) => void;
  amount: string;
  setAmount: (v: string) => void;
  amountError: string | null;
  action: Action | null;
  busy: boolean;
  error: string | null;
  notice: string | null;
  done: Done | null;
  claimed: boolean;
  onStake: () => void;
  onClaim: () => void;
}) {
  const live = coreMode() === "live";
  // A market cancelled on-chain refunds every stake (SnapMarkets Cancelled), when the core says so.
  const cancelled = market.status === "cancelled";
  const balanceText = balance === null ? "…" : mask(hidden, `${formatAmount(balance, 6, 2)} USDC`);
  const quick = [10, 25, 50, 100];

  return (
    <>
      <span className="pmLabel">{status === "open" ? "Stake" : status === "resolved" ? (market.status === "resolved" ? "Result" : "Settled") : cancelled ? "Cancelled" : "Closed"}</span>
      <h3 className="pmPanelQuestion">{market.question}</h3>
      <p className="pmPanelWhen">
        <Clock size={13} /> {closesText(market, now)} · {dateText(market.closesAt)}
      </p>

      {status === "open" && (
        <>
          <div className="pmChoice" role="radiogroup" aria-label="Outcome">
            {market.outcomes.map((o, i) => (
              <button
                key={o}
                type="button"
                role="radio"
                aria-checked={outcome === i}
                className={`pmChoiceBtn ${tone(o)}`}
                disabled={busy}
                onClick={() => setOutcome(i)}
              >
                <b>{o}</b>
                <small>{outcome === i ? "Your pick" : `Stake on ${o}`}</small>
              </button>
            ))}
          </div>

          <label className="pmField">
            <span className="pmLabel">Amount</span>
            <span className={`pmInput ${amountError ? "invalid" : ""}`}>
              <input
                inputMode="decimal"
                autoComplete="off"
                placeholder="0.00"
                value={amount}
                disabled={busy}
                onChange={(e) => setAmount(e.target.value)}
                aria-invalid={!!amountError}
              />
              <span>USDC</span>
            </span>
          </label>
          <div className="pmBalance">
            <span>
              Private balance <b>{balanceText}</b>
            </span>
            <span className="pmQuick">
              {quick.map((q) => (
                <button key={q} type="button" disabled={busy} onClick={() => setAmount(String(q))}>
                  {q}
                </button>
              ))}
              <button type="button" disabled={busy || !balance} onClick={() => balance && setAmount(formatAmount(balance, 6))}>
                Max
              </button>
            </span>
          </div>
          {amountError && <p className="pmFieldError">{amountError}</p>}

          <p className="pmPrivacy">
            <Lock size={15} />
            <span>
              Your side and amount are both hidden: you stake on every outcome, zero on all but your choice. If your
              pick wins, you share the pool, less a 1% fee, in proportion to your stake (no fee if nobody backed the winner).
            </span>
          </p>

          <button
            type="button"
            className="key primary lg wide pmPrimary"
            disabled={busy || outcome === null || !amount.trim() || !!amountError}
            onClick={onStake}
          >
            {action?.kind === "stake" ? (
              <>
                <LoaderCircle size={17} className="pmSpin" /> Staking…
              </>
            ) : outcome === null ? (
              "Pick an outcome"
            ) : !amount.trim() ? (
              "Enter an amount"
            ) : (
              `Stake privately on ${market.outcomes[outcome]}`
            )}
          </button>
        </>
      )}

      {status === "closed" && (
        <p className="pmNotice">
          <Clock size={16} />{" "}
          {cancelled
            ? "Cancelled: every stake is refunded to your private USDC."
            : live
              ? "Staking has closed. Once the result is posted, SNAP! sends every payout to private USDC automatically."
              : "Staking has closed. Claims open once the result is in."}
        </p>
      )}

      {status === "resolved" && (
        <>
          <div className="pmWinner">
            <Trophy size={18} />
            <span>
              <b>{market.outcomes[market.winner!]} won</b>
              <small>{market.status === "resolved" ? "The pool totals are posted shortly." : "Pool totals are public now."} Your stake and payout stay private.</small>
            </span>
          </div>
          {/* Live, the SNAP! backend claims settled markets for every staker (backend jobs/markets.ts), as private swap
              does for batches: no button. The demo keeps the manual claim. */}
          {live ? (
            <p className="pmHint">Payouts go to your private USDC automatically once the totals are posted. Only you learn yours.</p>
          ) : (
            <>
              <button type="button" className="key primary lg wide pmPrimary" disabled={busy || claimed} onClick={onClaim}>
                {action?.kind === "claim" ? (
                  <>
                    <LoaderCircle size={17} className="pmSpin" /> Claiming…
                  </>
                ) : claimed ? (
                  "Claimed"
                ) : (
                  "Claim winnings"
                )}
              </button>
              <p className="pmHint">Only you learn your payout. It goes to your private USDC balance.</p>
            </>
          )}
        </>
      )}

      {action && <Steps action={action} />}
      {error && (
        <p className="pmNotice error" role="alert">
          <AlertCircle size={16} /> {error}
        </p>
      )}
      {notice && !action && (
        <p className="pmNotice" role="status">
          <Info size={16} /> {notice}
        </p>
      )}
      {done && !action && (
        <p className="pmNotice success" role="status">
          <CircleCheck size={16} />{" "}
          {done.kind === "stake"
            ? `Staked ${mask(hidden, formatAmount(done.staked ?? 0n, 6, 2))} USDC on ${done.side}. Only you can see it.`
            : "Claimed. Any winnings are in your private USDC balance."}
          <TxLink hashes={done.hashes} before=" " />
        </p>
      )}
    </>
  );
}

function Steps({ action }: { action: Action }) {
  const steps = [...plannedSteps, ...action.seen.filter((s) => !plannedSteps.includes(s))];
  const at = action.step ? steps.indexOf(action.step) : -1;
  return (
    <ol className="pmSteps" aria-live="polite">
      {steps.map((s, i) => {
        const state = i < at ? "done" : i === at ? "active" : "todo";
        return (
          <li key={s} className={state}>
            <span className="pmStepIcon">
              {state === "done" ? <Check size={13} /> : state === "active" ? <LoaderCircle size={14} className="pmSpin" /> : null}
            </span>
            <span>
              {stepLabels[s]}
              {state === "active" && action.detail && <small>{action.detail}</small>}
              {state === "active" && <TxLink hash={action.hash} label="Sent: view it on BscScan" />}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
