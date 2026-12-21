"use client";
// Light or dark colours for the whole wallet, remembered on this device. wallet.css holds both sets; data-theme on
// <html> picks one.
import { useSyncExternalStore } from "react";
import { Moon, Sun } from "lucide-react";

import { themeKey } from "./themeScript";

type Theme = "light" | "dark";
const event = "snap-theme";

const current = (): Theme => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");
function apply(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  window.dispatchEvent(new Event(event));
}
function applySaved() {
  try {
    apply(localStorage.getItem(themeKey) === "dark" ? "dark" : "light");
  } catch {}
}
// The extension's page can't run themeScript, so the saved theme is applied when this file loads.
if (typeof document !== "undefined") applySaved();

function subscribe(update: () => void) {
  const elsewhere = (e: StorageEvent) => {
    if (e.key === themeKey) applySaved();
  };
  window.addEventListener("storage", elsewhere);
  window.addEventListener(event, update);
  return () => {
    window.removeEventListener("storage", elsewhere);
    window.removeEventListener(event, update);
  };
}

function choose(theme: Theme) {
  try {
    localStorage.setItem(themeKey, theme);
  } catch {}
  apply(theme);
}

/** One icon that switches between light and dark. It shows the mode a press will give. */
export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, current, () => "light");
  const next = theme === "dark" ? "light" : "dark";
  const label = `Switch to ${next} mode`;
  return (
    <button type="button" className="themeToggle" aria-label={label} title={label} onClick={() => choose(next)}>
      {next === "dark" ? <Moon size={17} /> : <Sun size={17} />}
    </button>
  );
}
