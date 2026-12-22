"use client";
// Shared pieces for the in-app protocol panels (wallet-ui/apps/protocols/<Name>Panel.tsx). ProtocolApp hosts each
// panel in its tab and passes PanelProps; a panel reads and acts through snap.protocols.get(key), so every signature
// goes through the confirmation sheet and every request through Nym (live) or the demo (mock).
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { TokenIcon } from "../../Icons";
import { Check, CircleAlert, Info, LoaderCircle, RefreshCw } from "lucide-react";
import type {
  ActionOptions,
  Progress,
  ProtocolAdapters,
  ProtocolKey,
  ProtocolPosition,
  ProtocolState,
  SignIntent,
  SubWallet,
  TokenAmount,
} from "@snap/utils/mock";
import { formatUnits, parseUnits } from "viem";

import { isCancel } from "../../ConfirmSheet";
import Dropdown, { type DropdownOption } from "../../Dropdown";
import { usd } from "../../data";
import { mask } from "../../privacy";
import { getSnap } from "../../snap";
import type { AppEntry } from "../catalog";

/** What ProtocolApp passes every panel. */
export interface PanelProps {
  /** The selected sub-wallet's index (the one the panel acts for). */
  subWallet: number;
  /** That sub-wallet as subWallets.list() returned it: label, address, relay-funded balances, gas. */
  wallet: SubWallet;
  app: AppEntry;
  /** Call after anything that changes balances: the host and the wallet on the left reload. */
  changed: () => void;
  /** Hide amounts (Profile, "Hide balances"): wrap displayed amounts in mask(hidden, text). */
  hidden: boolean;
}

/** Said calmly when the user cancels the confirmation sheet. */
export const CANCELLED = "Cancelled. Nothing was sent.";

/** An error in plain words. */
export const plain = (e: unknown) => (e instanceof Error && e.message ? e.message : "Something went wrong. Try again.");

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
 */
export function useProtocolState(key: ProtocolKey, subWallet: number, everyMs?: number) {
  const [state, setState] = useState<ProtocolState | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const id = ++seq.current;
    setLoading(true);
    try {
      const s = await (await adapterOf(key)).state(subWallet);
      if (id !== seq.current) return;
      setState(s);
      setError("");
    } catch (e) {
      if (id === seq.current) setError(plain(e));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [key, subWallet]);
  useEffect(() => {
    setState(null);
    setError("");
    void reload();
  }, [reload]);
  useEffect(() => {
    if (!everyMs) return;
    const t = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") void reload();
    }, everyMs);
    return () => clearInterval(t);
  }, [everyMs, reload]);
  return { state, error, loading, reload };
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
  const { state, error, loading, reload } = useProtocolState(protocol, subWallet);
  return (
    <Card title="Your position" extra={<Reload onClick={() => void reload()} loading={loading} />}>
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
