"use client";
// A dropdown in the wallet's own style, in place of the browser's native select menu.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";

export interface DropdownOption {
  value: string;
  label: string;
  /** A colour square before the label (chart categories). */
  swatch?: string;
  /** Small text after the label (a share, a balance). */
  hint?: string;
}

export default function Dropdown({
  value,
  options,
  onChange,
  ariaLabel,
  className = "",
  align = "left",
  children,
}: {
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  ariaLabel: string;
  className?: string;
  align?: "left" | "right";
  /** What the closed control shows; the selected option's label by default. */
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const current = options.find((o) => o.value === value);

  // Close on a press outside or Escape; move through options with the arrow keys.
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const items = [...(list.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", keys);
    list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"], button')?.focus();
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", keys);
    };
  }, [open]);

  return (
    <div className={`dropdown ${className}`} ref={root}>
      <button
        type="button"
        className="dropdownTrigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {children ?? (
          <>
            {current?.swatch && <i className="swatch" style={{ background: current.swatch }} />}
            <span>{current?.label}</span>
          </>
        )}
        <ChevronDown size={16} className="dropdownChevron" />
      </button>
      {open && (
        <div className={`dropdownMenu ${align}`} role="listbox" aria-label={ariaLabel} ref={list}>
          {options.map((o) => (
            <button
              type="button"
              key={o.value}
              role="option"
              aria-selected={o.value === value}
              onClick={() => {
                onChange(o.value);
                setOpen(false);
              }}
            >
              {o.swatch && <i className="swatch" style={{ background: o.swatch }} />}
              <span className="dropdownLabel">{o.label}</span>
              {o.hint && <small>{o.hint}</small>}
              {o.value === value && <Check size={16} className="dropdownCheck" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
