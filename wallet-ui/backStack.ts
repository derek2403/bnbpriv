"use client";
// Back navigation inside the wallet. Opening a sub-screen (an app, the Send page, a picker inside Send) pushes a
// browser history entry with a way to undo it, so the phone's back gesture and the browser's back button step back
// inside the wallet instead of leaving it. In-app back buttons call `goBack()` so both paths stay in step.
const undo: (() => void)[] = [];
let listening = false;

function listen() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("popstate", () => undo.pop()?.());
}

/** Record a step that the back gesture should undo. */
export function pushBack(step: () => void) {
  listen();
  undo.push(step);
  history.pushState({ snapBack: undo.length }, "");
}

/** Step back if a sub-screen was opened through `pushBack`; returns false when there is nothing to undo. */
export function goBack() {
  if (!undo.length) return false;
  history.back();
  return true;
}

/** Forget pending steps, e.g. when a tab is tapped and the old sub-screens no longer exist. */
export function clearBack() {
  if (!undo.length) return;
  const n = undo.length;
  undo.length = 0;
  // Rewind the matching history entries; with the list already empty, their popstate runs nothing.
  history.go(-n);
}
