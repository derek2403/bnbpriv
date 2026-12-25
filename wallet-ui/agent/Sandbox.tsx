import { useEffect, useRef, useState } from "react";
import { parseUnits } from "viem";
import { emptyBook, enter, settle, stopReason } from "./book";
import { market, type Price } from "./market";

export default function Sandbox({ quote, name }: { quote?: Price; name: string }) {
  const [book, setBook] = useState(emptyBook);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  async function cycle() {
    setError("");
    if (busy) return;
    setBusy(true);
    const ctl = new AbortController();
    controller.current = ctl;
    try {
      if (book.position) {
        const pool = await market();
        const q = await pool.poolQuote(
          { from: "BNB", to: "USDC", amountIn: parseUnits(book.position.bnb, 18), slippageBps: 50 },
          ctl.signal,
        );
        ctl.signal.throwIfAborted();
        setBook(settle(book, Number(q.amountOut)));
      } else if (quote) setBook(enter(book, quote));
    } catch (e) {
      setError(book.position ? "Exit quote unavailable. Position remains open." : (e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const reason = book.position ? "" : stopReason(book, quote ? Math.round(Number(quote.amount) * 1e6) : 1);
  return (
    <section className="dkCard">
      <h2>Risk rehearsal</h2>
      <p>
        Paper trades only · No funds or addresses created. Uses pool quotes, excluding gas. Resets when Agent Mode
        closes.
      </p>
      <div className="aoQuote">
        <strong>
          {name} · Virtual wallet #{book.cycle}
        </strong>
        <p>
          Spent {book.spent / 1e6} / 60 USDC · Net {book.pnl / 1e6} USDC
        </p>
        <p>{book.position ? "Open · " + book.position.bnb + " BNB" : "No open position"} · Pause at 10 USDC loss</p>
        {book.last && <p>{book.last}</p>}
      </div>
      <button disabled={busy || !!reason || (!quote && !book.position)} onClick={() => void cycle()}>
        {busy
          ? "Checking…"
          : book.position
            ? "Close & rotate wallet"
            : quote
              ? "Simulate " + quote.amount + " USDC buy"
              : "Get a quote first"}
      </button>
      <p role="status">{error || reason}</p>
    </section>
  );
}
