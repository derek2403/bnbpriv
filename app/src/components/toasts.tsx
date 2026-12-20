"use client";

import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";

type Toast = { id: number; text: string; tone: "info" | "error" };
const ToastContext = createContext<(text: string, tone?: Toast["tone"]) => void>(() => {});
export const useToast = () => useContext(ToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(0);
  const remove = (id: number) => setToasts((all) => all.filter((t) => t.id !== id));

  const show = useCallback((text: string, tone: Toast["tone"] = "info") => {
    const id = nextId.current++;
    setToasts((all) => [...all.slice(-2), { id, text, tone }]);
    setTimeout(() => remove(id), tone === "error" ? 9_000 : 5_000);
  }, []);

  return (
    <ToastContext value={show}>
      {children}
      <div aria-live="polite" className="fixed right-4 bottom-4 z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`flex items-start justify-between gap-3 rounded border bg-sheet px-4 py-3 text-sm shadow-lg ${
              t.tone === "error" ? "border-down text-down" : "border-ink"
            }`}
          >
            <span className="min-w-0 break-words">{t.text}</span>
            <button onClick={() => remove(t.id)} aria-label="Dismiss" className="leading-none">
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastContext>
  );
}
