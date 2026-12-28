"use client";
// Shared pieces for the in-app protocol panels (wallet-ui/apps/protocols/<Name>Panel.tsx). ProtocolApp hosts each
// panel under the account picker and passes PanelProps; a panel reads and acts through snap.protocols.get(key), so
// every signature goes through the confirmation sheet, and in live mode an app's public data (markets, prices, books)
// goes direct in Balanced while everything naming the account goes through Nym (utils/src/protocols/types.ts AppRoute).
// A panel reads the two apart: its markets show as soon as the direct read answers, and an account read that fails
// shows only in the account's own section, with a Retry (ReadError, Alerts onRetry), never blanking the markets.
//
// SNAP!'s own tokens (USDC, BNB, the stocks) come from the account's ONE shared balance read (accountStore.ts, passed
// in as `wallet`); a platform's own tokens (CAKE, VAI, meme coins) come from its state. Panels never top an account
// up: a missing token shows NeedFunds, whose "Add funds" opens the Accounts page.
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { TokenIcon } from "../../Icons";
import { Check, CircleAlert, Info, LoaderCircle, RefreshCw, WalletCards } from "lucide-react";
import {
  ASSETS,
  MAIN_ACCOUNT,
  isAssetSymbol,
  relayOf,
  type ActionOptions,
  type AssetSymbol,
  type Progress,
  type ProtocolAdapters,
  type ProtocolKey,
  type ProtocolPosition,
  type ProtocolState,
  type SignIntent,
  type SubWallet,
  type TokenAmount,
} from "@snap/utils/mock";
import { formatUnits, parseUnits } from "viem";

import { openAccounts } from "../../accountsNav";
import { AccountFeeActions } from "../../GasActions";
import { applyDeltas } from "../../accountStore";
import { isCancel } from "../../ConfirmSheet";
import Dropdown, { type DropdownOption } from "../../Dropdown";
import { usd } from "../../data";
import { mask } from "../../privacy";
import { getSnap } from "../../snap";
import TxLink from "../../TxLink";
import type { AppEntry } from "../catalog";
import { agoText, useStaleWhileRevalidate } from "../fastOpen";
import { errorText } from "../../errors";

/**
 * The index a panel gets when the user picked the main account, in public ("Main account (public)" in the account
 * picker): the core's MAIN_ACCOUNT (-1), which every adapter and context takes as the main account.
 */
export { MAIN_ACCOUNT };

/** What ProtocolApp passes every panel. */
export interface PanelProps {
  /** The picked account's index (the one the panel acts for), or MAIN_ACCOUNT for the main account. */
  subWallet: number;
  /**
   * That account from the shared balance read (accountStore.ts): label, address, every SNAP! token it holds, gas. For
   * the main account, the main account as one: its address, public balances and BNB, labelled "Main account (public)".
   */
  wallet: SubWallet;
  /** "private": one of the user's accounts. "main": the main account, in public. */
  mode?: "private" | "main";
  app: AppEntry;
  /**
   * Call after anything that changes balances: the account's balances are read again at once (unless the panel just
   * applied what moved, applyMoved), and the wallet on the left reloads.
   */
  changed: () => void;
  /** Hide amounts (Profile, "Hide balances"): wrap displayed amounts in mask(hidden, text). */
  hidden: boolean;
}

/**
 * The account a panel acts for, and its app (ProtocolApp provides it): lets an error say what to do with buttons, e.g.
 * an account that can't pay a network fee gets "Add USDC" and "Top up gas account".
 */
export const PanelAccount = createContext<{ index: number; appId: string; appName: string } | null>(null);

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
 * The account's state at the protocol: loads on mount and when the account changes, reloads on demand and,
 * with `everyMs`, on a timer while the tab is visible.
 *
 * Stale-while-revalidate (fastOpen.ts): live, the last state read for this account (kept sealed on this device) is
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
  // The transactions the last action sent (ActionResult.hashes), for its notice's BscScan links.
  const [hashes, setHashes] = useState<string[]>([]);
  const [cancelled, setCancelled] = useState(false);
  const afterRef = useRef(after);
  afterRef.current = after;
  const run = useCallback(async <T,>(name: string, fn: (opts: ActionOptions) => Promise<T>, done?: (result: T) => string | undefined): Promise<T | undefined> => {
    setBusy(name);
    setProgress(undefined);
    setError("");
    setNotice("");
    setHashes([]);
    setCancelled(false);
    try {
      const result = await fn({ onProgress: setProgress });
      // Done: every step chip checked (none spinning) while the balances are read again below.
      setProgress(DONE);
      setHashes(hashesOf(result));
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
    setHashes([]);
    setCancelled(false);
  }, []);
  return { busy, progress, error, notice, hashes, cancelled, run, clear, setError, setNotice };
}

/** Options with an intent added: `opts` from useAction plus the action's one confirmation sheet. */
export const withIntent = (opts: ActionOptions, intent: SignIntent): ActionOptions => ({ ...opts, intent });

// ------------------------------------------------------------------ messages

/** The core's NoFeePayerError, as errorText words it: no one can pay the account's network fee. */
const NO_FEE_PAYER = /can't pay the network fee/;

export function ErrorText({ text }: { text?: string }) {
  const panel = useContext(PanelAccount);
  if (!text) return null;
  // An account that can't pay a network fee: the ways out, as buttons (nothing was sent). The gas account only helps
  // with "Cover network fees automatically" and the station on; when SNAP!'s sponsor can't be reached, none does.
  const noPayer = !!panel && panel.index >= 0 && NO_FEE_PAYER.test(text);
  return (
    <div className="prError" role="alert">
      <CircleAlert size={15} /> {text}
      {noPayer && (
        <AccountFeeActions
          text={text}
          className="key sm"
          icons
          wrapClass="ppErrorButtons"
          addUsdc={() => openAccounts({ account: panel.index, fund: [{ asset: "USDC", amount: "" }], from: { appId: panel.appId, appName: panel.appName } })}
        />
      )}
    </div>
  );
}

/**
 * The on-chain transactions an action resolved with: ActionResult.hashes, a sponsored batch's hashes, or a TxResult's
 * hash. Off-chain actions (an Aster order, a Predict.fun order) have none, so they get no explorer link.
 */
export function hashesOf(result: unknown): string[] {
  if (!result || typeof result !== "object") return [];
  const r = result as { hashes?: unknown; hash?: unknown };
  const list = Array.isArray(r.hashes) ? r.hashes : [];
  return [...list, r.hash].filter((h): h is string => typeof h === "string");
}

/** A done line, with the BscScan link of each transaction it sent (live only). */
export function Notice({ text, hashes }: { text?: string; hashes?: readonly string[] }) {
  if (!text) return null;
  return (
    <div className="prNotice" role="status">
      <Check size={15} /> {text}
      <TxLink hashes={hashes} before=" " />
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

/**
 * Plain-language notes (meta.notes): test tokens, odd testnet prices, minimums. `mode` "main": the adapter's notes for
 * the main address (meta.mainNotes: no relay, no sponsored fees), or its plain notes when it has none.
 */
export function Notes({ notes: given, mainNotes, mode = "private" }: { notes?: string[]; mainNotes?: string[]; mode?: "private" | "main" }) {
  const notes = mode === "main" ? (mainNotes ?? given) : given;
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

/** useAction's progress once the action has succeeded: every chip checked, none spinning. */
export const DONE: Progress = { step: "confirming" };

const STEPS: { step: Progress["step"]; label: string }[] = [
  { step: "signing", label: "Sign" },
  { step: "sending", label: "Send" },
  { step: "confirming", label: "Confirm" },
];

/** An account's transaction's progress: sign, send, confirm (no encryption: accounts act in public). */
export function ProgressSteps({ progress }: { progress?: Progress }) {
  const at = progress === DONE ? STEPS.length : progress ? STEPS.findIndex((s) => s.step === progress.step) : 0;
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
      {/* Sent, not confirmed yet: its transaction on BscScan (live). Once done, the notice links it instead. */}
      {progress !== DONE && <TxLink hash={progress?.hash} label="Sent: view it on BscScan" />}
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
          <button type="button" className="key sm prMax" onClick={() => onChange(max)} disabled={disabled}>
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
    <div className="seg full ppSeg" role="radiogroup" aria-label={ariaLabel}>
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

/** The account's tokens (holdingsOf), titled "In <account>" by default. */
export function Balances({ balances, hidden, wallet, title }: { balances: TokenAmount[]; hidden: boolean; wallet?: Pick<SubWallet, "label" | "index">; title?: string }) {
  const heading = title ?? (!wallet ? "In this account" : wallet.index === MAIN_ACCOUNT ? "At your main address" : `In ${wallet.label}`);
  return (
    <div className="ppBalances">
      <h4>{heading}</h4>
      <ul>
        {!balances.length && (
          <li>{wallet?.index === MAIN_ACCOUNT ? "Nothing at your main address yet." : "Nothing here yet. Add funds to this account on the Accounts page."}</li>
        )}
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

/** The account's positions at the protocol, each with its rows, risk and an optional action. */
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

/** An adapter's alert for a read that failed ("Couldn't read positions from Predict.fun: …"): it gets a Retry. */
const READ_FAILED = /^Couldn't read /;

/**
 * Alerts from the state (e.g. "Health 1.12: add collateral or repay"). With `onRetry`, an alert for a failed read
 * (an account's positions or orders) gets a Retry button.
 */
export function Alerts({ alerts, onRetry, loading }: { alerts?: string[]; onRetry?: () => void; loading?: boolean }) {
  if (!alerts?.length) return null;
  const retry = !!onRetry && alerts.some((a) => READ_FAILED.test(a));
  return (
    <div className="ppAlerts" role="alert">
      {alerts.map((a) => (
        <p key={a}>
          <CircleAlert size={14} /> {a}
        </p>
      ))}
      {retry && <RetryButton onRetry={onRetry!} loading={loading} />}
    </div>
  );
}

function RetryButton({ onRetry, loading }: { onRetry: () => void; loading?: boolean }) {
  return (
    <button type="button" className="key sm" onClick={onRetry} disabled={loading} style={{ marginTop: 6 }}>
      {loading ? <LoaderCircle size={14} className="prSpin" aria-hidden /> : <RefreshCw size={14} aria-hidden />} {loading ? "Retrying…" : "Retry"}
    </button>
  );
}

/**
 * A read that failed, where its data would be, with a Retry: an account's (positions, orders, its account at the app)
 * in the account's section, or the markets' in the markets card. Each section fails on its own: the other stays.
 */
export function ReadError({ text, onRetry, loading }: { text?: string; onRetry: () => void; loading?: boolean }) {
  if (!text) return null;
  return (
    <div className="ppAlerts" role="alert">
      <p>
        <CircleAlert size={14} /> {text}
      </p>
      <RetryButton onRetry={onRetry} loading={loading} />
    </div>
  );
}

/** A small reload button for a card head. */
export function Reload({ onClick, loading }: { onClick: () => void; loading?: boolean }) {
  return (
    <button type="button" className="key sm icon ppReload" onClick={onClick} aria-label="Refresh" disabled={loading}>
      <RefreshCw size={15} className={loading ? "prSpin" : ""} />
    </button>
  );
}

/** A card in the panel: a head with a title (and optional extra), then its body. */
export function Card({ title, extra, children, className = "" }: { title: string; extra?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`plate prCard ${className}`.trim()} aria-label={title}>
      <div className="prCardHead">
        <h3>{title}</h3>
        {extra}
      </div>
      {children}
    </section>
  );
}

/**
 * A panel that only shows the account's balances and positions: the stub every <Name>Panel starts as, until
 * its builder replaces it.
 */
export function StatePanel({ protocol, subWallet, hidden }: { protocol: ProtocolKey; subWallet: number; hidden: boolean }) {
  const { state, error, loading, reload, stale, savedAt } = useProtocolState(protocol, subWallet);
  const retry = () => void reload();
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
      <ReadError text={error} onRetry={retry} loading={loading} />
      {!state && !error && <Loading />}
      {state && (
        <>
          <Alerts alerts={state.alerts} onRetry={retry} loading={loading} />
          <Balances balances={state.balances} hidden={hidden} />
          <Positions positions={state.positions} hidden={hidden} />
        </>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ the account's tokens (one balance source)

/** WBNB: BNB's relay pays it out, and an account's BNB balance counts it (native + WBNB). */
const WBNB = (ASSETS.BNB?.underlying ?? "").toLowerCase();
const UNDERLYING = new Map(Object.values(ASSETS).map((a) => [a.underlying.toLowerCase(), a.symbol] as const));

/**
 * The SNAP! asset a token in a platform's state or token list is (an account's balance holds it), or null for the
 * platform's own tokens (CAKE, VAI, a meme coin, Aster's test USDT). By address when it has one, so a meme coin
 * calling itself "USDC" isn't taken for USDC; native BNB and WBNB are both BNB.
 */
export function snapAssetOf(t: { symbol: string; token?: string; address?: string }): AssetSymbol | null {
  const address = (t.token ?? t.address)?.toLowerCase();
  if (address) return address === WBNB ? "BNB" : (UNDERLYING.get(address) ?? null);
  return isAssetSymbol(t.symbol) ? t.symbol : null;
}

/** What `wallet` holds of `asset` (its 6-decimal units), from the shared balance read. */
export const heldOf = (wallet: Pick<SubWallet, "balances">, asset: AssetSymbol) => wallet.balances.find((b) => b.asset === asset)?.amount ?? 0n;

/**
 * The account's tokens for a panel's holdings: every SNAP! asset it holds from the shared read (USDC always), then
 * the platform's own tokens from its state. SNAP! assets in the state are left out: the store is their one source.
 */
export function holdingsOf(wallet: Pick<SubWallet, "balances">, platform: TokenAmount[] = []): TokenAmount[] {
  const own = wallet.balances
    .filter((b) => b.asset === "USDC" || b.amount > 0n)
    .map((b) => ({ symbol: b.asset, decimals: ASSETS[b.asset]?.decimals ?? 6, amount: b.amount, usd: b.usd, testOnly: ASSETS[b.asset]?.testOnly || undefined }));
  return [...own, ...platform.filter((b) => !snapAssetOf(b) && b.amount > 0n)];
}

/** When each account last had a panel's deltas applied: the host then skips its own immediate re-read. */
const appliedAt = new Map<number, number>();
/**
 * After a panel's own confirmed transaction, what moved (SNAP! assets, in their 6-decimal units) shows at once in the
 * shared balances; the store reads the account again a few seconds later. Nothing for the main account.
 */
export function applyMoved(index: number, deltas: { asset: AssetSymbol; amount: bigint }[]) {
  const moved = deltas.filter((d) => d.amount !== 0n);
  if (index < 0 || !moved.length) return;
  appliedAt.set(index, Date.now());
  applyDeltas(index, moved);
}
/** Whether a panel applied deltas to `index` just now (ProtocolApp then lets the store's own re-read follow). */
export const recentlyApplied = (index: number) => Date.now() - (appliedAt.get(index) ?? 0) < 2_000;

/** A token's own units to SNAP!'s 6-decimal units (rounded down). */
export const toAssetUnits = (amount: bigint, decimals: number, asset: AssetSymbol) => {
  const d = ASSETS[asset]?.decimals ?? 6;
  return decimals >= d ? amount / 10n ** BigInt(decimals - d) : amount * 10n ** BigInt(d - decimals);
};
/** SNAP!'s 6-decimal units to a token's own units. */
export const fromAssetUnits = (amount: bigint, decimals: number, asset: AssetSymbol) => {
  const d = ASSETS[asset]?.decimals ?? 6;
  return decimals >= d ? amount * 10n ** BigInt(decimals - d) : amount / 10n ** BigInt(d - decimals);
};

/**
 * The chosen account lacks a token for this action: say so plainly, with "Add funds", which opens the Accounts
 * page's fund form for this account with the missing amount plus the relay fee filled in (rounded up). Apps never top up by themselves.
 * For the main account: what it holds in public, no button. `need` and `have` are in the asset's units (6 decimals);
 * `have` defaults to the shared read.
 */
export function NeedFunds({ appId, appName, wallet, asset, need, have, hidden = false }: { appId: string; appName: string; wallet: SubWallet; asset: AssetSymbol; need: bigint; have?: bigint; hidden?: boolean }) {
  const held = have ?? heldOf(wallet, asset);
  const d = ASSETS[asset]?.decimals ?? 6;
  // Shown to 2 decimals for USDC and up to 6 for the rest; the missing part plus the relay's fee (the relay pays out
  // less its fee), rounded up at that precision.
  const shown = asset === "USDC" ? 2 : 6;
  const step = 10n ** BigInt(Math.max(0, d - shown));
  const gap = need > held ? need - held + (relayOf(asset)?.fee ?? 0n) : 0n;
  const missing = ((gap + step - 1n) / step) * step;
  const text = (x: bigint) => mask(hidden, fmtUnits(x, d, shown));
  if (wallet.index === MAIN_ACCOUNT)
    return (
      <p className="prHint ppNeed" role="status">
        <Info size={13} aria-hidden /> Your main account holds {text(held)} public {asset}.
      </p>
    );
  return (
    <div className="ppNeed" role="status">
      <span>
        <Info size={13} aria-hidden /> {wallet.label} holds {text(held)} {asset}. This needs {text(need)}.
      </span>
      <button
        type="button"
        className="key sm"
        onClick={() => openAccounts({ account: wallet.index, fund: [{ asset, amount: fmtUnits(missing, d, shown).replace(/,/g, "") }], from: { appId, appName } })}
      >
        <WalletCards size={14} aria-hidden /> Add funds
      </button>
    </div>
  );
}
