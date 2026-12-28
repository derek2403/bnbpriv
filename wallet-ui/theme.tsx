"use client";
// Light or dark colours for the whole wallet, remembered on this device. wallet.css holds both sets of tokens
// (direction C, DESIGN.md); data-theme on <html> picks one. Objects keep their own material in both.
import { useSyncExternalStore } from "react";
import { Moon, Sun } from "lucide-react";

import { themeKey } from "./themeScript";

type Theme = "light" | "dark";
const event = "snap-theme";

const current = (): Theme => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");
function apply(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  paintBars();
  window.dispatchEvent(new Event(event));
}
/** The browser's own bars (a phone's status bar, an installed app's title bar) take the page colour of the theme. */
function paintBars() {
  const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
  if (!bg) return;
  document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((m) => (m.content = bg));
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

/** The theme in use, for code that has to draw something per theme (a chart's colours). */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, current, () => "light");
}

/** One icon that switches between light and dark. It shows the mode a press will give. */
export function ThemeToggle() {
  const theme = useTheme();
  const next = theme === "dark" ? "light" : "dark";
  const label = `Switch to ${next} mode`;
  return (
    <button type="button" className="themeToggle" aria-label={label} title={label} onClick={() => choose(next)}>
      {next === "dark" ? <Moon size={17} /> : <Sun size={17} />}
    </button>
  );
}
