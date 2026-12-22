"use client";
// Buy, on testnet: free test tokens from the SNAP! backend's faucet. It sends a little tBNB for gas and wraps test
// USDC, NVDA and TSLA straight into this wallet's private balance; nothing to sign. The request goes through the same
// fetch as everything else, so through the Nym mixnet when network privacy is on.
import { useEffect, useRef, useState } from "react";
import { Check, LoaderCircle, X } from "lucide-react";

import { BACKEND_URL, getSnap } from "./snap";
import { errorText } from "./errors";

interface FaucetStatus {
  state: "none" | "queued" | "sending" | "done" | "failed";
  steps: { label: string; state: string }[];
  error?: string;
  nextAllowedAt: number | null;
}

/** "100 cUSDC (private)" reads as "100 USDC, private"; the tBNB is for gas. */
const friendly = (label: string) => label.replace(/ c(\w+) \(private\)$/, " $1, private").replace(/ tBNB$/, " tBNB for gas");

const when = (ms: number) => new Date(ms).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" });

export default function TestTokens({ done }: { done: () => void }) {
  const [status, setStatus] = useState<FaucetStatus | null>(null);
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);
  const address = useRef("");
  const finished = useRef(false);

  async function read() {
    const r = await fetch(`${BACKEND_URL}/faucet/${address.current}`);
    const s = (await r.json()) as FaucetStatus;
    setStatus(s);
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

  // While a claim runs, follow it.
  useEffect(() => {
    if (status?.state !== "queued" && status?.state !== "sending") return;
    const t = setInterval(() => void read().catch(() => {}), 4000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.state]);

  async function claim() {
    setAsking(true);
    setError("");
    try {
      const r = await fetch(`${BACKEND_URL}/faucet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: address.current }),
      });
      const body = (await r.json()) as Partial<FaucetStatus> & { error?: string };
      if (!r.ok && !body.state) throw new Error(body.error ?? `The faucet said no (${r.status})`);
      if (!r.ok && body.error) setError(body.error);
      setStatus(body as FaucetStatus);
    } catch (e) {
      setError(errorText(e, "Couldn't reach the faucet. Try again."));
    } finally {
      setAsking(false);
    }
  }

  const running = status?.state === "queued" || status?.state === "sending";
  const wait = status?.nextAllowedAt && status.nextAllowedAt > Date.now() ? status.nextAllowedAt : null;
  return (
    <div className="ttFaucet">
      <p>Free test tokens for BNB testnet: gas for your transactions, plus test dollars and stocks, straight into your private balance. Nothing to sign.</p>
      <ul className="ttList">
        {(status?.steps.length ? status.steps : [{ label: "0.01 tBNB", state: "" }, { label: "100 cUSDC (private)", state: "" }, { label: "1 cNVDA (private)", state: "" }, { label: "1 cTSLA (private)", state: "" }]).map((s) => (
          <li key={s.label} data-state={s.state}>
            <i>{s.state === "done" ? <Check size={13} strokeWidth={3} /> : s.state === "failed" ? <X size={13} strokeWidth={3} /> : s.state === "sending" ? <LoaderCircle size={13} className="ttSpin" /> : null}</i>
            {friendly(s.label)}
          </li>
        ))}
      </ul>
      {status?.state === "done" ? (
        <p className="ttDone">They&apos;re in your private balance. Only you can see the amounts.</p>
      ) : (
        <button className="primary" disabled={asking || running || !!wait || !address.current} onClick={claim}>
          {asking ? "Asking…" : running ? "Sending…" : wait ? `Again from ${when(wait)}` : "Get test tokens"}
        </button>
      )}
      {(error || status?.error) && <p className="asError">{error || status?.error}</p>}
      {running && <p className="asNote">Each step is a transaction on BNB testnet; this takes about a minute.</p>}
    </div>
  );
}
