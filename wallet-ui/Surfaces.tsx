"use client";
// Shared surfaces (direction C, surfaces.css): Plate, Chip, Well, AmountInput, Meter, InfoRow and toasts. Each is a
// thin wrapper over its classes; plain markup with the same classes works as well. None of these is pressable.
import {
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type CSSProperties,
  type InputHTMLAttributes,
  type ReactNode,
} from "react";
import { Check, Eye, Info, Lock, TriangleAlert } from "lucide-react";

import { MASK, useHideBalances } from "./privacy";

const vars = (v: Record<string, string | number | undefined>) => v as CSSProperties;

// ------------------------------------------------------------------ plate

/**
 * A card (depth-1). `flat` makes it paper (depth-0) for lists, `sunk` a well inside another plate, `lift` raises it
 * on hover when the whole plate is one link. `title` draws the small caps heading.
 */
export function Plate({
  as: Tag = "section",
  title,
  action,
  flat = false,
  sunk = false,
  lift = false,
  tight = false,
  className = "",
  children,
  ...rest
}: {
  as?: "section" | "div" | "article" | "aside";
  title?: ReactNode;
  /** Something at the right of the title (a small key, a chip). */
  action?: ReactNode;
  flat?: boolean;
  sunk?: boolean;
  lift?: boolean;
  tight?: boolean;
  className?: string;
  children?: ReactNode;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  id?: string;
}) {
  const cls = ["plate", flat && "flat", sunk && "sunk", lift && "lift", tight && "tight", className].filter(Boolean).join(" ");
  return (
    <Tag className={cls} {...rest}>
      {(title || action) && (
        <div className="plateTitle">
          {title && <span>{title}</span>}
          {action}
        </div>
      )}
      {children}
    </Tag>
  );
}

// ------------------------------------------------------------------ chip

export type ChipKind = "private" | "public" | "nym" | "accounts" | "neutral" | "testnet" | "danger";
const CHIP_TEXT: Record<ChipKind, string> = {
  private: "Private",
  public: "Public",
  nym: "Through Nym",
  accounts: "Account",
  neutral: "",
  testnet: "Testnet",
  danger: "",
};

/** Three dots hopping in turn: traffic through the mixnet (decorative). */
export function Hops() {
  return (
    <span className="hops" aria-hidden>
      <i />
      <i />
      <i />
    </span>
  );
}

/**
 * What something is, as a label with one colour per meaning: mint Private, butter Public, lilac Through Nym, sky
 * accounts. Not pressable. The text says it too, so colour is never the only signal.
 *   <Chip kind="private" />   <Chip kind="nym" size="lg" />   <Chip kind="neutral">In app</Chip>
 */
export function Chip({
  kind = "neutral",
  size = "md",
  icon = true,
  className = "",
  children,
}: {
  kind?: ChipKind;
  size?: "md" | "lg";
  /** The lock, eye or hops before the text (default true). */
  icon?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const glyph = !icon ? null : kind === "private" ? (
    <Lock aria-hidden />
  ) : kind === "public" ? (
    <Eye aria-hidden />
  ) : kind === "nym" ? (
    <Hops />
  ) : kind === "danger" ? (
    <TriangleAlert aria-hidden />
  ) : null;
  return (
    <span className={`chip ${kind}${size === "lg" ? " lg" : ""} ${className}`.trim()}>
      {glyph}
      {children ?? CHIP_TEXT[kind]}
    </span>
  );
}

// ------------------------------------------------------------------ wells and the amount input

/** A field sunk into its plate: an icon and an input (or a select). Label it with a <label className="fieldLabel">. */
export function Well({
  icon,
  invalid = false,
  className = "",
  children,
}: {
  icon?: ReactNode;
  invalid?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`well ${className}`.trim()} data-invalid={invalid ? "true" : undefined}>
      {icon}
      {children}
    </div>
  );
}

/**
 * The big amount you type, with a token key on the right (`token`) and a line under it (`foot`, e.g. "≈ $25.00" and
 * the balance with a Max key). The input is labelled by `label` (visible above when `showLabel`).
 */
export function AmountInput({
  value,
  onChange,
  label,
  showLabel = false,
  token,
  foot,
  invalid = false,
  className = "",
  ...input
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  showLabel?: boolean;
  token?: ReactNode;
  foot?: ReactNode;
  invalid?: boolean;
  className?: string;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "className">) {
  const id = useId();
  return (
    <div className={className}>
      {showLabel && (
        <label className="fieldLabel" htmlFor={id}>
          {label}
        </label>
      )}
      <div className="amountWell" data-invalid={invalid ? "true" : undefined}>
        <div className="amountTop">
          <input
            id={id}
            inputMode="decimal"
            autoComplete="off"
            placeholder="0"
            aria-label={showLabel ? undefined : label}
            aria-invalid={invalid || undefined}
            {...input}
            value={value}
            onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(e.target.value)}
          />
          {token}
        </div>
        {foot && <div className="amountFoot">{foot}</div>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ meter

export interface MeterPart {
  label: string;
  /** Its size; only the proportions matter. */
  value: number;
  /** A meaning colour (mint, butter, lilac, sky, berry, coral) or any CSS colour. */
  color: string;
  /** Formatted for the legend ("$5,688.58"); masked while balances are hidden. */
  amount?: string;
}
const MEANING = ["mint", "butter", "lilac", "sky", "berry", "coral", "plum"];
const colorOf = (c: string) => (MEANING.includes(c) ? `var(--${c})` : c);

/**
 * What a total is made of, as a bar of toy slabs with a legend (Home: private, public, accounts, positions). The bar
 * is decorative; the legend is a real description list. Amounts in the legend are masked while balances are hidden.
 */
export function Meter({
  parts,
  legend = true,
  size = "md",
  assemble = true,
  hidden,
  label,
  className = "",
}: {
  parts: MeterPart[];
  legend?: boolean;
  size?: "md" | "sm";
  assemble?: boolean;
  hidden?: boolean;
  /** A name for the legend ("Total balance, by kind"). */
  label?: string;
  className?: string;
}) {
  const wallet = useHideBalances().hidden;
  const isHidden = hidden ?? wallet;
  // Hidden balances: every part gets an equal slab (zero parts too), so the bar gives away neither the split nor
  // which kinds hold money, the same rule as the Gauge hiding its needle.
  const shown = isHidden ? parts : parts.filter((p) => p.value > 0);
  return (
    <div className={className}>
      <div
        className={`meter${size === "sm" ? " sm" : ""}${assemble ? " assemble" : ""}`}
        data-hidden={isHidden ? "" : undefined}
        aria-hidden
      >
        {shown.map((p, i) => (
          <i key={p.label} style={vars({ "--c": colorOf(p.color), "--part": isHidden ? 1 : p.value, "--n": i })} />
        ))}
      </div>
      {legend && (
        <dl className="meterLegend" aria-label={label} style={vars({ "--cols": Math.min(4, parts.length) })}>
          {parts.map((p) => (
            <div key={p.label}>
              <dt>
                <i style={vars({ "--c": colorOf(p.color) })} aria-hidden />
                {p.label}
              </dt>
              {p.amount !== undefined && <dd>{isHidden ? MASK : p.amount}</dd>}
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ info row

/** A sunk line with a coloured icon cap, for privacy notes and fees: <InfoRow icon={<Lock/>} tone="mint">…</InfoRow> */
export function InfoRow({
  icon,
  tone = "berry",
  className = "",
  children,
}: {
  icon: ReactNode;
  tone?: "mint" | "butter" | "lilac" | "sky" | "berry";
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`infoRow ${className}`.trim()}>
      <span className={`ico ${tone}`} aria-hidden>
        {icon}
      </span>
      <span>{children}</span>
    </div>
  );
}

// ------------------------------------------------------------------ toasts

export interface ToastItem {
  id: number;
  title: string;
  sub?: string;
  tone: "ok" | "info" | "danger";
  out?: boolean;
}
let toasts: ToastItem[] = [];
let toastSeq = 0;
const toastListeners = new Set<() => void>();
const emitToasts = () => toastListeners.forEach((l) => l());
const EMPTY: ToastItem[] = [];

/**
 * Shows a short message at the bottom ("Address copied"). It reads out politely to screen readers and goes after
 * 2.2 s (`ms`). Needs one <ToastHost/> mounted (Wallet.tsx, once).
 */
export function toast(title: string, opts: { sub?: string; tone?: ToastItem["tone"]; ms?: number } = {}) {
  const id = ++toastSeq;
  toasts = [...toasts.slice(-2), { id, title, sub: opts.sub, tone: opts.tone ?? "ok" }];
  emitToasts();
  const ms = opts.ms ?? 2200;
  setTimeout(() => {
    toasts = toasts.map((t) => (t.id === id ? { ...t, out: true } : t));
    emitToasts();
    setTimeout(() => {
      toasts = toasts.filter((t) => t.id !== id);
      emitToasts();
    }, 260);
  }, ms);
  return id;
}

/** One toast, for showing it inline (a demo, a static note). */
export function Toast({ title, sub, tone = "ok", out = false }: Omit<ToastItem, "id">) {
  return (
    <div className={`toast${tone === "ok" ? "" : ` ${tone}`}${out ? " out" : ""}`}>
      <span className="led" aria-hidden>
        {tone === "danger" ? <TriangleAlert /> : tone === "info" ? <Info /> : <Check />}
      </span>
      <div>
        {title}
        {sub && <small>{sub}</small>}
      </div>
    </div>
  );
}

/** Where toasts appear. Mount once; `raised` lifts them above a phone's floating tab bar. */
export function ToastHost({ raised = false }: { raised?: boolean }) {
  const items = useSyncExternalStore(
    (fn) => {
      toastListeners.add(fn);
      return () => void toastListeners.delete(fn);
    },
    () => toasts,
    () => EMPTY,
  );
  // The live region exists before the first toast, so the first one is read out too.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return (
    <div className={`toastHost${raised ? " raised" : ""}`} role="status" aria-live="polite">
      {ready && items.map((t) => <Toast key={t.id} title={t.title} sub={t.sub} tone={t.tone} out={t.out} />)}
    </div>
  );
}
