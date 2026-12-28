"use client";
// Keys (direction C, buttons.css): React wrappers for the .key family. Plain <button className="key primary"> works
// the same; these add the loading spinner, the toy key's cap and the right ARIA for segments and switches.
import type { ButtonHTMLAttributes, ReactNode } from "react";

export type KeyVariant = "secondary" | "primary" | "ghost" | "danger";
export type KeySize = "sm" | "md" | "lg";

/** The class list for a key, for elements that can't be a <Key> (an <a>, a <label>). */
export function keyClass({
  variant = "secondary",
  size = "md",
  icon = false,
  wide = false,
}: { variant?: KeyVariant; size?: KeySize; icon?: boolean; wide?: boolean } = {}) {
  return ["key", variant !== "secondary" && variant, size !== "md" && size, icon && "icon", wide && "wide"].filter(Boolean).join(" ");
}

/**
 * A button that is a key. `icon` keys are round and need an aria-label. `loading` keeps the label (and the key's
 * width and name) but hides it under a spinner and sets aria-busy; the key can't be pressed while loading.
 *   <Key variant="primary" size="lg" wide onClick={review}>Review send</Key>
 *   <Key icon aria-label="Copy address"><Copy size={18} /></Key>
 */
export function Key({
  variant = "secondary",
  size = "md",
  icon = false,
  wide = false,
  loading = false,
  className = "",
  type = "button",
  children,
  ...rest
}: {
  variant?: KeyVariant;
  size?: KeySize;
  icon?: boolean;
  wide?: boolean;
  loading?: boolean;
  className?: string;
  children: ReactNode;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "children">) {
  return (
    <button
      type={type}
      className={`${keyClass({ variant, size, icon, wide })} ${className}`.trim()}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <span>{children}</span> : children}
      {loading && <i className="spin" aria-hidden data-motion="essential" />}
    </button>
  );
}

export type CapColor = "berry" | "mint" | "lilac" | "butter" | "sky";

/**
 * Home's square action key: a coloured cap (its own little key) over the label. Cap colours follow meaning:
 * berry sends, mint receives, lilac swaps, butter buys, sky accounts.
 *   <ToyKey cap="berry" icon={<ArrowUpRight />} onClick={send}>Send</ToyKey>
 */
export function ToyKey({
  cap,
  icon,
  className = "",
  children,
  ...rest
}: {
  cap: CapColor;
  icon: ReactNode;
  className?: string;
  children: ReactNode;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "children">) {
  return (
    <button type="button" className={`key toyKey ${className}`.trim()} {...rest}>
      <span className={`cap ${cap}`} aria-hidden>
        {icon}
      </span>
      {children}
    </button>
  );
}

/**
 * A segmented control: a sunk track; the chosen option is a raised key (aria-pressed). For filters and views.
 *   <Segmented label="Asset filter" value={f} onChange={setF} options={[{ value: "all", label: "All" }, …]} />
 */
export function Segmented<T extends string>({
  label,
  value,
  onChange,
  options,
  full = false,
  className = "",
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: ReactNode; ariaLabel?: string }[];
  full?: boolean;
  className?: string;
}) {
  return (
    <div className={`seg${full ? " full" : ""} ${className}`.trim()} role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={o.value === value}
          aria-label={o.ariaLabel}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** An on/off switch: a key that slides in a sunk track. `label` is its accessible name. */
export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
  className = "",
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`toggle ${className}`.trim()}
      onClick={() => onChange(!checked)}
    />
  );
}
