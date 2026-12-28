"use client";
// Pay a payment request, as a full page: opened from a link (https://<site domain>/#snap:pay?r=…) or one pasted into
// Send. Shows what the request asks for, who gets it and what is public, then pays it from the main account's
// private balance with the same spending limits as a private send.
import { useEffect, useState } from "react";
import { ArrowLeft, EyeOff, Globe, Wallet } from "lucide-react";
import { formatAmount, type PaymentRequest, type SignIntent } from "@snap/utils/mock";

import { tokens } from "./data";
import { TokenIcon } from "./Icons";
import { checkOutgoing, recordSpend, worthOf } from "./limits";
import { mask, useHideBalances } from "./privacy";
import { cachedBalances, coreMode, getSnap } from "./snap";
import TxLink from "./TxLink";
import { DoneTicket, lastSix } from "./SendMotion";
import { isCancel } from "./ConfirmSheet";
import { errorText } from "./errors";
import { mainFeePayer } from "./gas";
import { MainGasActions, mainGasHelp } from "./GasActions";

const plain = (e: unknown) => errorText(e);
const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const stepText = (p: { step: string; detail?: string }) => p.detail ?? `${p.step[0]!.toUpperCase()}${p.step.slice(1)}…`;

/**
 * The note as the link's maker wrote it, made safe to show: only text, without control or invisible characters
 * (direction overrides could make it read differently than it is), and short (SNAP! makes notes of 60 at most).
 */
function cleanNote(memo: unknown): string | undefined {
  if (typeof memo !== "string") return undefined;
  const text = memo.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/** What paying a request does, for the confirmation sheet. */
function payIntent(r: PaymentRequest): SignIntent {
  const amount = `${formatAmount(r.amount)} ${r.asset}`;
  return {
    title: `Pay ${amount}`,
    rows: [
      { label: "To", value: r.payee },
      { label: "Amount", value: amount },
      ...(r.memo ? [{ label: "Note", value: r.memo }] : []),
      { label: "From", value: "Your main account" },
    ],
    private: ["The amount, on-chain (anyone with the link can read what it asks for)"],
    public: r.privateReceive
      ? ["Your main address, as the sender", "The one-time address it pays, which isn't linked to the requester", "That a transfer happened, and when"]
      : ["Your main address, as the sender", "The requester's address", "Which request you paid, and when"],
    feePayer: mainFeePayer(),
    // A private request is paid with a plain private transfer to its one-time address; a normal one through PaymentRequests.
    steps: [{ label: "Pay", functionName: r.privateReceive ? "confidentialTransfer" : "confidentialTransferAndCall" }],
  };
}

function Head({ back, disabled }: { back: () => void; disabled?: boolean }) {
  return (
    <header className="sndHead">
      <button type="button" className="key icon sm sndBack" aria-label="Back" onClick={back} disabled={disabled}>
        <ArrowLeft size={20} />
      </button>
      <div>
        <h1>Pay request</h1>
      </div>
    </header>
  );
}

export default function PayPage({ link, back, paid }: { link: string; back: () => void; paid: () => void }) {
  const { hidden } = useHideBalances();
  const demo = coreMode() === "demo";
  const [request, setRequest] = useState<PaymentRequest | null>(null);
  const [invalid, setInvalid] = useState("");
  const [main, setMain] = useState("");
  /** The payer's private balance of the requested token; null while it decrypts. */
  const [balance, setBalance] = useState<bigint | null>(null);
  const [balanceError, setBalanceError] = useState("");
  const [own, setOwn] = useState(false);
  const [progress, setProgress] = useState("");
  // Sent, not confirmed yet: the payment's transaction (live).
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  /** The error was that nothing can pay the network fee: the ways out, as buttons. */
  const [gasHelp, setGasHelp] = useState(false);
  /** A calm note, e.g. after the confirmation sheet was cancelled. */
  const [notice, setNotice] = useState("");
  const [done, setDone] = useState<{ amount: string; symbol: string; to: string; hashes: string[]; at: number } | null>(null);

  // Read the link, then the balance: the cached one at once, the fresh one when it has decrypted.
  useEffect(() => {
    let live = true;
    void (async () => {
      let snap, req: PaymentRequest;
      try {
        snap = await getSnap();
        req = await snap.payments.parseRequestLink(link);
        // The link is anyone's: its note is shown, never trusted as it comes.
        req = { ...req, memo: cleanNote(req.memo) };
      } catch (e) {
        if (live) setInvalid(plain(e));
        return;
      }
      if (!live) return;
      if (req.amount <= 0n) {
        setInvalid("It asks for no money.");
        return;
      }
      setRequest(req);
      let address = "";
      try {
        address = snap.keys.address();
        setMain(address);
      } catch {}
      const cached = cachedBalances(address ? { kind: "main", address: address as `0x${string}` } : undefined);
      const held = cached?.find((b) => b.asset === req.asset);
      if (held) setBalance(held.amount);
      void snap.payments.requests().then(
        (mine) => live && setOwn(mine.some((r) => r.id.toLowerCase() === req.id.toLowerCase())),
        () => {},
      );
      try {
        const fresh = await snap.balances.private();
        if (live) setBalance(fresh.find((b) => b.asset === req.asset)?.amount ?? 0n);
      } catch (e) {
        if (live && !held) setBalanceError(plain(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [link]);

  const short = !!request && balance !== null && request.amount > balance;
  // A confidential transfer larger than the balance would move nothing, so wait for the balance before paying.
  const ready = !!request && balance !== null && !short && request.amount > 0n && !progress;

  async function pay() {
    if (!ready || !request) return;
    setError("");
    setGasHelp(false);
    setNotice("");
    setProgress("Waiting for you to confirm…");
    try {
      const snap = await getSnap();
      const payer = snap.keys.address();
      // The same spending limits as a private send (snap.ts sendPrivately).
      const dollars = worthOf(request.amount, (await snap.balances.prices())[request.asset]);
      checkOutgoing(payer, dollars);
      // Every transaction it sends (a network-fee top-up may come first), each linked when done.
      const sent: string[] = [];
      const r = await snap.payments.payRequest(request.id, request.amount, {
        onProgress: (p) => {
          setProgress(stepText(p));
          if (p.hash) {
            sent.push(p.hash);
            setPending(p.hash);
          }
        },
        intent: payIntent(request),
      });
      recordSpend(payer, dollars);
      setDone({ amount: `${formatAmount(request.amount)} ${request.asset}`, symbol: request.asset, to: request.payee, hashes: [...sent, r.hash], at: Date.now() });
      paid();
    } catch (e) {
      // Cancelled in the confirmation sheet: nothing went out, and the page is ready to try again.
      if (isCancel(e)) setNotice("Cancelled. Nothing was sent.");
      else {
        setError(plain(e));
        setGasHelp(mainGasHelp(e));
      }
    }
    setProgress("");
    setPending(undefined);
  }

  if (done)
    return (
      <section className="dkCard snd">
        <div className="sndBody sndDone" role="status">
          <h1>Paid {done.amount}</h1>
          {/* The same ticket as a send's (SendMotion): the coin to the payee's address, then the facts. */}
          <DoneTicket pill="Paid" symbol={done.symbol} lock end={`…${lastSix(done.to)}`} title="Request paid" detail={done.to} at={done.at} />
          <p className="sndNote">
            The amount stays hidden on-chain; your address shows as the sender.
            {demo && " This is the demo wallet, so no real funds moved."}
          </p>
          <TxLink hashes={done.hashes} showHash className="txBlock" />
          <footer className="sndFoot">
            <button type="button" className="key primary lg wide" onClick={back}>
              Done
            </button>
          </footer>
        </div>
      </section>
    );

  if (invalid)
    return (
      <section className="dkCard snd">
        <div className="sndBody">
          <Head back={back} />
          <div className="reqBad" role="alert">
            <strong>This payment link doesn't work</strong>
            <p>{invalid}</p>
            {demo && <p>The demo wallet only opens requests made in this browser since it was last loaded.</p>}
          </div>
          <footer className="sndFoot">
            <button type="button" className="key lg wide" onClick={back}>
              Back
            </button>
          </footer>
        </div>
      </section>
    );

  const color = request ? tokens.find((t) => t.symbol === request.asset)?.color : undefined;
  return (
    <section className="dkCard snd">
      <form
        className="sndBody"
        onSubmit={(e) => {
          e.preventDefault();
          void pay();
        }}
      >
        <Head back={back} disabled={!!progress} />
        {!request ? (
          <p className="sndNote reqWait" aria-live="polite">
            Opening the request…
          </p>
        ) : (
          <>
            <div className="reqPayAmount">
              <TokenIcon symbol={request.asset} size={52} color={color} raised />
              <strong>
                {formatAmount(request.amount)} {request.asset}
              </strong>
              {request.memo && <p className="reqPayMemo">“{request.memo}”</p>}
            </div>

            <div className="sndList reqFacts">
              <div className="sndRow">
                <span className={`ico ${request.privateReceive ? "mint" : "butter"}`} aria-hidden>
                  {request.privateReceive ? <EyeOff /> : <Globe />}
                </span>
                <span>
                  {/* In full: a shortened address is easy to fake with a look-alike one. */}
                  <strong>To</strong>
                  <span className="sndAddress">{request.payee}</span>
                  <small>
                    {request.privateReceive
                      ? "Pays a one-time address, so the requester's main address isn't revealed. The amount stays hidden on-chain; your address shows as the sender."
                      : "The requester's address is public. The amount stays hidden on-chain; your address shows as the sender."}
                  </small>
                </span>
              </div>
              <div className="sndRow">
                <span className="ico berry" aria-hidden>
                  <Wallet />
                </span>
                <span>
                  <strong>From your main account{main ? ` · ${shortAddress(main)}` : ""}</strong>
                  <small>
                    Private balance:{" "}
                    {balance !== null
                      ? `${mask(hidden, formatAmount(balance))} ${request.asset}`
                      : balanceError
                        ? "couldn't read it"
                        : "checking…"}
                  </small>
                </span>
              </div>
            </div>

            {own && <p className="sndNote">This request was made by this wallet.</p>}
            {short && (
              <p className="sndError" role="alert">
                Not enough {request.asset} in your private balance. Use Get test tokens on Home, or Swap, to get some.
              </p>
            )}
            {balanceError && balance === null && (
              <p className="sndError" role="alert">
                Couldn't read your balance: {balanceError}
              </p>
            )}
            {error && (
              <div className="sndError" role="alert">
                {error}
                {gasHelp && <MainGasActions />}
              </div>
            )}
            {notice && (
              <p className="sndNote" role="status">
                {notice}
              </p>
            )}
            {demo && <p className="sndNote">Demo wallet: no real funds move.</p>}
          </>
        )}

        {progress && <TxLink hash={pending} label="Sent: view it on BscScan" className="txBlock" />}
        <footer className="sndFoot">
          <button className="key primary lg wide" disabled={!ready} aria-live="polite">
            {progress ||
              (!request
                ? "Pay"
                : balance === null && !balanceError
                  ? "Checking your balance…"
                  : `Pay ${formatAmount(request.amount)} ${request.asset}`)}
          </button>
        </footer>
      </form>
    </section>
  );
}
