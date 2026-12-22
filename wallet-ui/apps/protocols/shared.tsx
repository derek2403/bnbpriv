"use client";
// Shared pieces for the in-app protocol panels (wallet-ui/apps/protocols/<Name>Panel.tsx). ProtocolApp hosts each
// panel in its tab and passes PanelProps; a panel reads and acts through snap.protocols.get(key), so every signature
// goes through the confirmation sheet and every request through Nym (live) or the demo (mock).
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { TokenIcon } from "../../Icons";
import { Check, CircleAlert, Info, LoaderCircle, RefreshCw, Shuffle } from "lucide-react";
import {
  ASSETS,
  MAIN_ACCOUNT,
  fundingAmountText,
  relayOf,
  type ActionOptions,
  type AssetSymbol,
  type Progress,
  type ProtocolAdapters,
  type ProtocolKey,
  type ProtocolPosition,
  type ProtocolState,
  type RelayStatus,
  type SignIntent,
  type SubWallet,
  type TokenAmount,
} from "@snap/utils/mock";
import { formatUnits, parseUnits } from "viem";

import { isCancel } from "../../ConfirmSheet";
import Dropdown, { type DropdownOption } from "../../Dropdown";
import { usd } from "../../data";
import { checkIncoming, checkOutgoing, recordSpend } from "../../limits";
import { mask } from "../../privacy";
import { getSnap } from "../../snap";
import SmallCrowdStep from "../../SmallCrowd";
import { fundIntent } from "../../subWalletIntents";
import type { AppEntry } from "../catalog";
import { agoText, useStaleWhileRevalidate } from "../fastOpen";
import { errorText } from "../../errors";

/**
 * The index a panel gets when the user chose to use the platform from the main account, in public (ProtocolApp's
 * "Use with my main account"): the core's MAIN_ACCOUNT (-1), which every adapter and context takes as the main account.
 */
export { MAIN_ACCOUNT };

/** What ProtocolApp passes every panel. */
export interface PanelProps {
  /** The selected sub-wallet's index (the one the panel acts for), or MAIN_ACCOUNT in main-account mode. */
  subWallet: number;
  /**
   * That sub-wallet as subWallets.list() returned it: label, address, relay-funded balances, gas. In main-account
   * mode, the main account as one: its address, public balances and BNB, labelled "Main account (public)".
   */
  wallet: SubWallet;
  /** "private": a sub-wallet, which on-demand funding can top up through the relay. "main": the main account, in public. */
  mode?: "private" | "main";
  app: AppEntry;
  /** Call after anything that changes balances: the host and the wallet on the left reload. */
  changed: () => void;
  /** Hide amounts (Profile, "Hide balances"): wrap displayed amounts in mask(hidden, text). */
  hidden: boolean;
}

/** Said calmly when the user cancels the confirmation sheet. */
export const CANCELLED = "Cancelled. Nothing was sent.";

/** An error in plain words (see wallet-ui/errors.ts). */
export const plain = (e: unknown) => errorText(e);

/** "12.34" from raw units, at most `max` decimals, with thousands separators. */
export function fmtUnits(amount: bigint, decimals: number, max = 4): string {
  const [whole, frac = ""] = formatUnits(amount, decimals).split(".");
  const f = frac.slice(0, max).replace(/0+$/, "");
  return `${BigInt(whole!).toLocaleString("en-US")}${f ? `.${f}` : ""}`;
}

/** Raw units from what the user typed; throws a plain message when it isn't a positive number. */
export function parseInput(text: string, decimals: number): bigint {
  const t = text.trim().replace(/,/g, "");
  if (!/^\d*\.?\d*$/.test(t) || t === "" || t === ".") throw new Error("Enter an amount");
  const [, frac = ""] = t.split(".");
  if (frac.length > decimals) throw new Error(`At most ${decimals} decimals`);
  const v = parseUnits(t, decimals);
  if (v <= 0n) throw new Error("Enter an amount above zero");
  return v;
}

/** The adapter for `key` (live or demo, whichever core is running). */
export async function adapterOf<K extends ProtocolKey>(key: K): Promise<ProtocolAdapters[K]> {
  const snap = await getSnap();
  return snap.protocols.get(key);
}

/**
 * The sub-wallet's state at the protocol: loads on mount and when the sub-wallet changes, reloads on demand and,
 * with `everyMs`, on a timer while the tab is visible.
 *
 * Stale-while-revalidate (fastOpen.ts): live, the last state read for this sub-wallet (kept sealed on this device) is
 * shown at once while the fresh read goes through the mixnet; `stale` is true while what is shown is that saved copy,
 * and `savedAt` says when it was read (show <Freshness/>). Demo mode has no saved copy: read, then show.
 */
export function useProtocolState(key: ProtocolKey, subWallet: number, everyMs?: number) {
  const r = useStaleWhileRevalidate<ProtocolState>("state", `${key}:${subWallet}`, async () => (await adapterOf(key)).state(subWallet), everyMs);
  return { state: r.value, error: r.error, loading: r.loading, reload: r.reload, stale: r.stale, savedAt: r.savedAt };
}

/**
 * The quiet marker for a value shown from the saved copy: "Updating…" while the fresh read runs, "Last known, 3 min
 * ago" when it couldn't refresh. Nothing once the value is fresh.
 */
export function Freshness({ stale, loading, savedAt }: { stale: boolean; loading?: boolean; savedAt?: number | null }) {
  if (!stale) return null;
  return (
    <small role="status" style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--muted)", fontSize: 12, fontWeight: 400 }}>
      {loading ? (
        <>
          <LoaderCircle size={11} className="prSpin" aria-hidden /> Updating…
        </>
      ) : (
        <>Last known{savedAt ? `, ${agoText(savedAt)}` : ""}</>
      )}
    </small>
  );
}

/**
 * Runs one user action at a time: progress, a calm message on cancel, a plain error otherwise, and a notice on
 * success. `run(name, fn)` passes `fn` the ActionOptions to forward to the adapter (add your intent to them).
 */
export function useAction(after?: () => unknown) {
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | undefined>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [cancelled, setCancelled] = useState(false);
  const afterRef = useRef(after);
  afterRef.current = after;
  const run = useCallback(async <T,>(name: string, fn: (opts: ActionOptions) => Promise<T>, done?: (result: T) => string | undefined): Promise<T | undefined> => {
    setBusy(name);
    setProgress(undefined);
    setError("");
    setNotice("");
    setCancelled(false);
    try {
      const result = await fn({ onProgress: setProgress });
      const text = done?.(result);
      if (text) setNotice(text);
      await afterRef.current?.();
      return result;
    } catch (e) {
      if (isCancel(e)) setCancelled(true);
      else setError(plain(e));
      return undefined;
    } finally {
      setBusy(null);
      setProgress(undefined);
    }
  }, []);
  const clear = useCallback(() => {
    setError("");
    setNotice("");
    setCancelled(false);
  }, []);
  return { busy, progress, error, notice, cancelled, run, clear, setError, setNotice };
}

/** Options with an intent added: `opts` from useAction plus the action's one confirmation sheet. */
export const withIntent = (opts: ActionOptions, intent: SignIntent): ActionOptions => ({ ...opts, intent });

// ------------------------------------------------------------------ messages

export function ErrorText({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <div className="prError" role="alert">
      <CircleAlert size={15} /> {text}
    </div>
  );
}

export function Notice({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <div className="prNotice" role="status">
      <Check size={15} /> {text}
    </div>
  );
}

/** The calm cancelled line, shown next to the button the user cancelled from. */
export function Cancelled({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <p className="prHint" role="status">
      <Info size={13} /> {CANCELLED}
    </p>
  );
}

/** Plain-language notes (meta.notes): test tokens, odd testnet prices, minimums. */
export function Notes({ notes }: { notes?: string[] }) {
  if (!notes?.length) return null;
  return (
    <details className="ppAbout">
      <summary>About this testnet</summary>
      <ul className="ppNotes">
        {notes.map((n) => (
          <li key={n}>
            <Info size={13} /> <span>{n}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Reserve space, e.g. while the state loads. */
export function Loading({ text = "Loading…" }: { text?: string }) {
  return (
    <div className="ppSkeleton" role="status" aria-label={text}>
      <i /><i /><i />
    </div>
  );
}

// ------------------------------------------------------------------ progress

const STEPS: { step: Progress["step"]; label: string }[] = [
  { step: "signing", label: "Sign" },
  { step: "sending", label: "Send" },
  { step: "confirming", label: "Confirm" },
];

/** A sub-wallet transaction's progress: sign, send, confirm (no encryption: sub-wallets act in public). */
export function ProgressSteps({ progress }: { progress?: Progress }) {
  const at = progress ? STEPS.findIndex((s) => s.step === progress.step) : 0;
  const current = at < 0 ? 0 : at;
  return (
    <div className="prSteps" role="status" aria-live="polite">
      <ol>
        {STEPS.map((s, i) => (
          <li key={s.step} className={i < current ? "done" : i === current ? "now" : ""}>
            <i>{i < current ? <Check size={11} strokeWidth={3} /> : i === current ? <LoaderCircle size={11} className="prSpin" /> : null}</i>
            {s.label}
          </li>
        ))}
      </ol>
      {progress?.detail && <small>{progress.detail}</small>}
    </div>
  );
}

// ------------------------------------------------------------------ inputs

/** An amount field with an optional Max and the token's symbol (or a token picker in `token`). */
export function AmountInput({
  value,
  onChange,
  symbol,
  label = "Amount",
  balance,
  max,
  disabled,
  token,
  ariaLabel,
}: {
  value: string;
  onChange: (v: string) => void;
  symbol?: string;
  label?: string;
  /** Shown beside the label, e.g. "Balance 12.5 USDC" (already masked by the caller when hidden). */
  balance?: string;
  /** Plain decimal text Max fills in; no Max button when undefined. */
  max?: string;
  disabled?: boolean;
  /** In place of the symbol: e.g. a TokenSelect. */
  token?: ReactNode;
  ariaLabel?: string;
}) {
  return (
    <div className="prField">
      <span className="prLabel">
        {label}
        {balance && <em>{balance}</em>}
      </span>
      <div className="prAmount">
        <input
          inputMode="decimal"
          placeholder="0.00"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          aria-label={ariaLabel ?? `${label}${symbol ? ` of ${symbol}` : ""}`}
        />
        {max !== undefined && (
          <button type="button" className="prMax" onClick={() => onChange(max)} disabled={disabled}>
            Max
          </button>
        )}
        {token ?? (symbol && <span className="prAsset">{symbol}</span>)}
      </div>
    </div>
  );
}

/** A token (or market, or outcome) picker in the wallet's dropdown style. */
export function TokenSelect({ value, options, onChange, ariaLabel, compact }: { value: string; options: DropdownOption[]; onChange: (v: string) => void; ariaLabel: string; compact?: boolean }) {
  return <Dropdown className={compact ? "ppTokenSelect" : "prDropdown"} ariaLabel={ariaLabel} value={value} options={options} onChange={onChange} align="right" />;
}

/** Two or more choices side by side (Buy / Sell, Long / Short, Supply / Withdraw). */
export function Segmented<T extends string>({ value, options, onChange, ariaLabel, disabled }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; ariaLabel: string; disabled?: boolean }) {
  return (
    <div className="ppSeg" role="radiogroup" aria-label={ariaLabel}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} onClick={() => onChange(o.value)} disabled={disabled}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Label/value rows, e.g. a quote: "You receive", "Price impact", "Network fee". */
export function Rows({ rows }: { rows: { label: string; value: ReactNode }[] }) {
  if (!rows.length) return null;
  return (
    <dl className="ppRows">
      {rows.map((r) => (
        <div key={r.label}>
          <dt>{r.label}</dt>
          <dd>{r.value}</dd>
        </div>
      ))}
    </dl>
  );
}

// ------------------------------------------------------------------ state

/** The sub-wallet's balances at the protocol. */
export function Balances({ balances, hidden, title = "In this sub-wallet" }: { balances: TokenAmount[]; hidden: boolean; title?: string }) {
  return (
    <div className="ppBalances">
      <h4>{title}</h4>
      <ul>
        {!balances.length && <li>Fund this sub-wallet to see your tokens.</li>}
        {balances.map((b) => (
          <li key={`${b.symbol}:${b.token ?? "native"}`}>
            <span>
              <TokenIcon symbol={b.symbol} size={28} color="var(--muted)" />
              {b.symbol}
              {b.testOnly && <em className="ppTest">test</em>}
            </span>
            <b>{mask(hidden, fmtUnits(b.amount, b.decimals))}</b>
            {b.usd != null && <small>{mask(hidden, usd(b.usd))}</small>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The sub-wallet's positions at the protocol, each with its rows, risk and an optional action. */
export function Positions({
  positions,
  hidden,
  empty = "No positions yet.",
  title = "Positions",
  action,
}: {
  positions: ProtocolPosition[];
  hidden: boolean;
  empty?: string;
  title?: string;
  /** A button per position, e.g. Close or Withdraw. */
  action?: (p: ProtocolPosition) => ReactNode;
}) {
  return (
    <div className="ppPositions">
      <h4>{title}</h4>
      {positions.length === 0 ? (
        <p className="ppEmpty">{empty}</p>
      ) : (
        <ul>
          {positions.map((p) => (
            <li key={p.id} className="ppPosition">
              <div className="ppPositionHead">
                <b>{p.label}</b>
                {p.valueUsd != null && <span>{mask(hidden, usd(p.valueUsd))}</span>}
                {p.pnlUsd != null && (
                  <span className={p.pnlUsd >= 0 ? "up" : "down"}>
                    {mask(hidden, `${p.pnlUsd >= 0 ? "+" : "−"}${usd(Math.abs(p.pnlUsd))}`)}
                  </span>
                )}
              </div>
              {p.rows.length > 0 && (
                <dl className="ppRows">
                  {p.rows.map((r) => (
                    <div key={r.label}>
                      <dt>{r.label}</dt>
                      <dd>{mask(hidden, r.value)}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {p.risk !== undefined && p.risk > 0 && (
                <div className="ppRisk" aria-label={`Liquidation risk ${Math.round(p.risk * 100)}%`}>
                  <span style={{ width: `${Math.min(100, p.risk * 100)}%` }} className={p.risk > 0.7 ? "high" : p.risk > 0.4 ? "mid" : ""} />
                </div>
              )}
              {p.note && <p className="ppNote">{p.note}</p>}
              {action && <div className="ppPositionActions">{action(p)}</div>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Alerts from the state (e.g. "Health 1.12: add collateral or repay"). */
export function Alerts({ alerts }: { alerts?: string[] }) {
  if (!alerts?.length) return null;
  return (
    <div className="ppAlerts" role="alert">
      {alerts.map((a) => (
        <p key={a}>
          <CircleAlert size={14} /> {a}
        </p>
      ))}
    </div>
  );
}

/** A small reload button for a card head. */
export function Reload({ onClick, loading }: { onClick: () => void; loading?: boolean }) {
  return (
    <button type="button" className="prIcon ppReload" onClick={onClick} aria-label="Refresh" disabled={loading}>
      <RefreshCw size={15} className={loading ? "prSpin" : ""} />
    </button>
  );
}

/** A card in the panel: a head with a title (and optional extra), then its body. */
export function Card({ title, extra, children, className = "" }: { title: string; extra?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`prCard ${className}`} aria-label={title}>
      <div className="prCardHead">
        <h3>{title}</h3>
        {extra}
      </div>
      {children}
    </section>
  );
}

/**
 * A panel that only shows the sub-wallet's balances and positions: the stub every <Name>Panel starts as, until
 * its builder replaces it.
 */
export function StatePanel({ protocol, subWallet, hidden }: { protocol: ProtocolKey; subWallet: number; hidden: boolean }) {
  const { state, error, loading, reload, stale, savedAt } = useProtocolState(protocol, subWallet);
  return (
    <Card
      title="Your position"
      extra={
        <>
          <Freshness stale={stale} loading={loading} savedAt={savedAt} />
          <Reload onClick={() => void reload()} loading={loading} />
        </>
      }
    >
      <ErrorText text={error} />
      {!state && !error && <Loading />}
      {state && (
        <>
          <Alerts alerts={state.alerts} />
          <Balances balances={state.balances} hidden={hidden} />
          <Positions positions={state.positions} hidden={hidden} />
        </>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ on-demand funding

/** One top-up through the relay on its way, and the action that runs when it lands. */
export interface TopUpJob {
  stage: "plan" | "deposit" | "relay" | "running" | "error";
  /** The token sent (each has its own relay); USDC unless the action spends another. */
  asset: AssetSymbol;
  /** Units of `asset` sent (the shortfall, a small buffer and the relay's fee); 0 while it is being worked out. */
  amount: bigint;
  /** The action that runs afterwards, e.g. "swap 200 USDC for BNB". */
  then: string;
  progress?: Progress;
  status?: RelayStatus;
  /** Set while the relay asks whether to withdraw from a small crowd. */
  crowd?: { have: number; need: number; answer: (ok: boolean) => void };
  error?: string;
}

/** What a top-up and the action after it show on the confirmation sheet. */
function topUpIntent(w: { label: string; address: string }, asset: AssetSymbol, amount: bigint, then: string): SignIntent {
  const shown = fundingAmountText(asset, amount, relayOf(asset)?.fee ?? 0n);
  const base = fundIntent(w, shown, asset);
  return {
    ...base,
    title: `Top up ${w.label} privately with ${shown} ${asset}`,
    rows: [...(base.rows ?? []), { label: "Then", value: `${then[0]!.toUpperCase()}${then.slice(1)}: you confirm it once the money arrives` }],
  };
}

/**
 * On-demand funding for a panel: when an action needs more of a token than the sub-wallet holds, `start` tops the
 * sub-wallet up through that token's relay (private, from the main account's private balance), waits for the money,
 * then runs the action. The page must stay open meanwhile. Off in main-account mode (`enabled` false).
 * `need` is what the action spends in all, in the token's SNAP! units (6 decimals, as balances); USDC by default.
 * The core sizes the top-up (snap.protocols.planFunding).
 */
export function useTopUp({ subWallet, wallet, changed, enabled = true }: { subWallet: number; wallet: SubWallet; changed: () => unknown; enabled?: boolean }) {
  const [job, setJob] = useState<TopUpJob | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const changedRef = useRef(changed);
  changedRef.current = changed;
  const update = (patch: Partial<TopUpJob>) => setJob((j) => (j ? { ...j, ...patch } : j));

  /** Tops up what `need` lacks (plus a buffer and the relay fee), then runs `run` (which shows its own result). */
  const start = useCallback(
    async (need: bigint, then: string, run: () => Promise<unknown>, asset: AssetSymbol = "USDC") => {
      if (!enabled || subWallet === MAIN_ACCOUNT || !relayOf(asset)) return run();
      setCancelled(false);
      setJob({ stage: "plan", asset, amount: 0n, then });
      try {
        const snap = await getSnap();
        const plan = await snap.protocols.planFunding(subWallet, asset, need);
        if (plan.deposit === 0n) {
          setJob(null);
          return run();
        }
        const amount = plan.deposit;
        update({ stage: "deposit", amount });
        const main = snap.keys.address();
        // In dollars at today's price (USDC: the amount), for the limits.
        const prices: Partial<Record<string, number>> = asset === "USDC" ? {} : await snap.balances.prices().catch(() => ({}));
        // No price: NaN, so a set limit refuses rather than counting the top-up as $0 (limits.ts).
        const price = asset === "USDC" ? 1 : prices[asset];
        const dollars = price && price > 0 ? (Number(amount) / 10 ** (ASSETS[asset]?.decimals ?? 6)) * price : NaN;
        const held = wallet.balances.reduce((t, b) => t + (b.usd ?? 0), 0);
        // Limits from Profile: the main account's, then the sub-wallet's.
        checkOutgoing(main, dollars);
        checkIncoming(wallet.address, dollars, held);
        await snap.subWallets.fundAndWait(subWallet, asset, amount, {
          intent: topUpIntent(wallet, asset, amount, then),
          onProgress: (progress) => update({ progress }),
          onStatus: (status) => update({ stage: "relay", status }),
          onSmallCrowd: (status) =>
            new Promise<boolean>((resolve) =>
              update({
                crowd: {
                  have: status.crowd?.have ?? 0,
                  need: status.crowd?.need ?? 0,
                  answer: (ok) => {
                    update({ crowd: undefined });
                    resolve(ok);
                  },
                },
              }),
            ),
        });
        recordSpend(main, dollars);
        recordSpend(wallet.address, dollars);
        update({ stage: "running", crowd: undefined });
        await changedRef.current();
        await run();
        setJob(null);
      } catch (e) {
        if (isCancel(e)) {
          setJob(null);
          setCancelled(true);
        } else update({ stage: "error", error: plain(e), crowd: undefined });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [enabled, subWallet, wallet],
  );
  const clear = useCallback(() => {
    setJob(null);
    setCancelled(false);
  }, []);
  return { job, start, clear, cancelled, busy: !!job && job.stage !== "error", enabled };
}

/** The relay steps of an on-demand top-up, in order. */
const TOP_UP_STEPS: { key: string; label: string; states: (RelayStatus["state"] | "deposit" | "running")[] }[] = [
  { key: "deposit", label: "Deposit", states: ["deposit", "depositing"] },
  { key: "batch", label: "Batch", states: ["waiting-bucket"] },
  { key: "delay", label: "Delay", states: ["waiting-delay"] },
  { key: "arrive", label: "Arrive", states: ["withdrawing", "unwrapping"] },
  { key: "run", label: "Go", states: ["done", "running"] },
];

/** The top-up's progress card: relay steps, the batch filling, the delay, the small-crowd choice, then the action. */
export function TopUpProgress({ job, walletLabel, hidden, dismiss }: { job: TopUpJob; walletLabel: string; hidden: boolean; dismiss: () => void }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  const s = job.status;
  const now: string = job.stage === "running" ? "running" : job.stage === "deposit" || job.stage === "plan" || !s ? "deposit" : s.state;
  const at = TOP_UP_STEPS.findIndex((x) => x.states.includes(now as never));
  const fill = s?.state === "waiting-bucket" ? s.bucketFill : undefined;
  const left = s?.state === "waiting-delay" && s.readyAt ? Math.max(0, Math.round((s.readyAt - Date.now()) / 1000)) : undefined;
  const what = job.amount > 0n ? mask(hidden, `${fundingAmountText(job.asset, job.amount, relayOf(job.asset)?.fee ?? 0n)} ${job.asset}`) : job.asset;
  let text: string;
  if (job.stage === "error") text = job.error ?? "The top-up stopped.";
  else if (job.stage === "running") text = `Arrived in ${walletLabel}. Now: ${job.then}.`;
  else if (job.stage === "plan") text = "Working out the top-up…";
  else if (job.stage === "deposit") text = job.progress?.detail ?? "Depositing your hidden amount into the relay…";
  else if (job.crowd) text = `Waiting for more people to use the relay: ${job.crowd.have} of ${job.crowd.need}`;
  else if (s?.state === "waiting-bucket") text = fill ? `Waiting for the batch to fill with other people's deposits: ${fill.have} of ${fill.need}` : "Waiting for the batch to fill with other people's deposits";
  else if (s?.state === "waiting-delay") text = `A random wait before the withdrawal${left !== undefined ? ` (about ${left} s left)` : ""}`;
  else if (s?.state === "withdrawing" || s?.state === "unwrapping") text = s.detail ?? `Withdrawing to ${walletLabel}…`;
  else if (s?.state === "done") text = `Arrived in ${walletLabel}`;
  else text = s?.detail ?? "Following the relay…";

  return (
    <section className={`ppTopUp ${job.stage === "error" ? "failed" : ""}`} aria-label="Private top-up">
      <div className="ppTopUpHead">
        <Shuffle size={15} aria-hidden />
        <b>
          Topping up {walletLabel} privately: {what}, then {job.then}
        </b>
      </div>
      <ol className="prTrack" aria-label="Top-up progress">
        {TOP_UP_STEPS.map((x, i) => (
          <li key={x.key} className={job.stage === "error" ? (i < at ? "done" : "") : i < at ? "done" : i === at ? "now" : ""}>
            <i />
            <span>{x.label}</span>
          </li>
        ))}
      </ol>
      <p className={job.stage === "error" ? "prError" : "ppTopUpNote"} role={job.stage === "error" ? "alert" : "status"} aria-live="polite">
        {job.stage === "error" && <CircleAlert size={15} />} {text}
      </p>
      {fill && !job.crowd && (
        <div className="prBar" aria-hidden>
          <span style={{ width: `${Math.min(100, (fill.have / Math.max(1, fill.need)) * 100)}%` }} />
        </div>
      )}
      {job.crowd && (
        <SmallCrowdStep have={job.crowd.have} need={job.crowd.need} who={walletLabel} onContinue={() => job.crowd?.answer(true)} />
      )}
      {job.stage === "error" ? (
        <button type="button" className="prGhost" onClick={dismiss}>
          Close
        </button>
      ) : job.stage !== "running" ? (
        <p className="prHint">
          <Info size={13} aria-hidden /> Keep this page open: the relay&apos;s last step runs from this device, then {job.then} asks you to confirm.
          Batching and the random wait take a few minutes.
        </p>
      ) : null}
    </section>
  );
}
