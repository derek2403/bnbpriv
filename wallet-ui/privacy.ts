"use client";
// Hide balances: one switch for the whole wallet, remembered on this device. While on, every amount and
// dollar value shows as ***** (percentages and prices stay: they say nothing about what you hold).
import { useSyncExternalStore } from "react";

const key = "snap-hide-balances";
const event = "snap-hide-balances";

function subscribe(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(event, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(event, update);
  };
}
function read() {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function useHideBalances() {
  const hidden = useSyncExternalStore(subscribe, read, () => false);
  function toggle() {
    try {
      localStorage.setItem(key, hidden ? "0" : "1");
    } catch {}
    window.dispatchEvent(new Event(event));
  }
  return { hidden, toggle };
}

export const MASK = "*****";
/** `text` unless balances are hidden. */
export const mask = (hidden: boolean, text: string) => (hidden ? MASK : text);
