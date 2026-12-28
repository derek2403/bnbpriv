"use client";
// Buy, on testnet: free test tokens from the SNAP! backend's faucet. It sends a little tBNB for gas and wraps test
// USDC, NVDA and TSLA straight into this wallet's private balance; nothing to sign. It names the main account, so it
// is on the main route: direct in Balanced and Fast, through the Nym mixnet in Maximum.
import { useEffect, useRef, useState } from "react";
import { Check, LoaderCircle, X } from "lucide-react";

import { BACKEND_URL, fetchVia, getSnap } from "./snap";
import TxLink from "./TxLink";

const mainFetch = fetchVia("main");
import { errorText } from "./errors";

interface FaucetStatus {
  state: "none" | "queued" | "sending" | "done" | "failed";
  steps: { id?: string; label: string; state: string }[];
  /** The faucet's transactions, per step (mint, approve, wrap or transfer). */
  txs?: { step: string; action: string; hash: string; ok: boolean }[];
  error?: string;
  nextAllowedAt: number | null;
}

/** "100 cUSDC (private)" reads as "100 USDC, private"; the tBNB pays network fees. */
const friendly = (label: string) => label.replace(/ c(\w+) \(private\)$/, " $1, private").replace(/ tBNB$/, " test BNB for network fees");
const PLACEHOLDER = ["0.01 tBNB", "100 cUSDC (private)", "1 cNVDA (private)", "1 cTSLA (private)"].map((label) => ({ label, state: "" }));
const RANK: Record<string, number> = { "": 0, queued: 0, sending: 1, done: 2, failed: 2 };

/** A step never goes backwards: a slow answer that left before a newer one can't un-tick an item. */
function merge(prev: FaucetStatus | null, next: FaucetStatus): FaucetStatus {
  if (!prev?.steps.length || next.state === "none") return next;
  return {
    ...next,
    steps: next.steps.map((s) => {
      const old = prev.steps.find((p) => p.label === s.label);
      return old && (RANK[old.state] ?? 0) > (RANK[s.state] ?? 0) ? old : s;
    }),
  };
}

const when = (ms: number) => new Date(ms).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" });

export default function TestTokens({ done, close }: { done: () => void; /** Closes the dialog it sits in. */ close?: () => void }) {
  const [status, setStatus] = useState<FaucetStatus | null>(null);
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);
  const address = useRef("");
  const finished = useRef(false);
  const root = useRef<HTMLDivElement>(null);

  async function read() {
    // Never a cached answer: each read is what shows the next item ticked.
    const r = await mainFetch(`${BACKEND_URL}/faucet/${address.current}`, { cache: "no-store" });
    const s = (await r.json()) as FaucetStatus;
    setStatus((prev) => merge(prev, s));
    if (s.state === "done" && !finished.current) {
      finished.current = true;
      // RPC nodes can lag the last transactions by a few seconds: read the balance again shortly after.
      done();
      setTimeout(done, 10_000);
      setTimeout(done, 25_000);
    }
    return s;
  }

  useEffect(() => {
    void getSnap()
      .then((s) => {
        address.current = s.keys.address();
        return read();
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // While a claim runs, follow it: one read at a time (through the mixnet, in Maximum, each can take seconds), the next
  // shortly after the last answer, so every item ticks soon after it arrives.
  const following = status?.state === "queued" || status?.state === "sending";
  useEffect(() => {
    if (!following) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      timer = setTimeout(() => {
        void read()
          .catch(() => {})
          .finally(() => !stopped && next());
      }, 1500);
    };
    next();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [following]);

  /** Done: closes the dialog. Without a `close`, presses the dialog's own Close button. */
  function finish() {
    if (close) return close();
    root.current?.closest("dialog")?.querySelector<HTMLButtonElement>(".dialogTitle button")?.click();
  }

  async function claim() {
    setAsking(true);
    setError("");
    try {
      const r = await mainFetch(`${BACKEND_URL}/faucet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: address.current }),
      });
      const body = (await r.json()) as Partial<FaucetStatus> & { error?: string };
      if (!r.ok && !body.state) throw new Error(body.error ?? `The faucet said no (${r.status})`);
      if (!r.ok && body.error) setError(body.error);
      setStatus((prev) => merge(prev, body as FaucetStatus));
    } catch (e) {
      setError(errorText(e, "Couldn't reach the faucet. Try again."));
    } finally {
      setAsking(false);
    }
  }

  const running = status?.state === "queued" || status?.state === "sending";
  const wait = status?.nextAllowedAt && status.nextAllowedAt > Date.now() ? status.nextAllowedAt : null;
  return (
    <div className="ttFaucet" ref={root}>
      <p>Free test tokens for BNB testnet. The dollars and stocks go straight into your private balance. Nothing to sign.</p>
      <ul className="ttList">
        {(status?.steps.length ? status.steps : PLACEHOLDER).map((s) => (
          <li key={s.label} data-state={s.state}>
            <i aria-hidden>{s.state === "done" ? <Check size={13} strokeWidth={3} /> : s.state === "failed" ? <X size={13} strokeWidth={3} /> : s.state === "sending" ? <LoaderCircle size={13} className="ttSpin" /> : null}</i>
            {friendly(s.label)}
            {/* The step's last transaction: the one that brought it into the wallet. */}
            <TxLink hash={status?.txs?.filter((t) => t.ok && "id" in s && t.step === s.id).at(-1)?.hash} className="ttTx" />
          </li>
        ))}
      </ul>
      {status?.state === "done" ? (
        <>
          <p className="ttDone">All here. Only you can see the amounts.</p>
          <p className="asNote">
            Your balance updates in a few seconds. The test BNB stays at your address in the open, to pay network fees.
            {wait && ` You can get more from ${when(wait)}.`}
          </p>
          <button className="key primary lg wide ttKey" onClick={finish}>
            Done
          </button>
        </>
      ) : (
        <button className="key primary lg wide ttKey" disabled={asking || running || !!wait || !address.current} onClick={claim}>
          {asking ? "Asking…" : running ? "Sending…" : wait ? `Again from ${when(wait)}` : "Get test tokens"}
        </button>
      )}
      {(error || status?.error) && <p className="asError">{error || status?.error}</p>}
      {running && <p className="asNote">Each item ticks off as it arrives. It takes about 30 s.</p>}
    </div>
  );
}
