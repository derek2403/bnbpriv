"use client";
// What Send shows once the user has confirmed: a payment terminal that takes a card and shows the last 6 characters of
// the address being paid (SendingScene), then a ticket of what was sent (SentTicket). Both move with CSS only
// (send.css, prefix snm) and hold still under prefers-reduced-motion.
import { useEffect, useRef } from "react";
import { ArrowRight, Check, LoaderCircle } from "lucide-react";

import { tokens } from "./data";
import { TokenIcon } from "./Icons";
import TxLink from "./TxLink";

/** The end of an address, as the terminal and the ticket show it. */
export const lastSix = (address: string) => address.slice(-6);

/** How long the terminal shows its tick before the ticket. */
export const APPROVED_MS = 1100;

/** The form (and its focused button) is gone when these show, so focus moves to the new title. */
function useTitleFocus() {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return title;
}

/** The terminal's body is a stack of plates, bottom to top; the card goes in between them. */
const PLATES = [0, 4, 8, 16, 20, 24];

export function SendingScene({
  amount,
  to,
  name,
  approved,
  status,
  seconds,
}: {
  /** "1 USDC" */
  amount: string;
  to: string;
  /** The recipient's name in the address book. */
  name?: string;
  /** The transfer has gone through. */
  approved: boolean;
  /** What is happening now, in a few words. */
  status: string;
  /** Seconds spent on a slow step; left out on the quick ones. */
  seconds?: number;
}) {
  const title = useTitleFocus();
  const end = lastSix(to);
  return (
    <div className={`sndBody snmSending${approved ? " approved" : ""}`}>
      <div className="snmScene" aria-hidden>
        <div className="snmDevice">
          <span className="snmShadow" />
          {PLATES.map((z) => (
            <span key={z} className="snmPlate" style={{ transform: `translateZ(${z}px)` }} />
          ))}
          <span className="snmCard">
            <i />
          </span>
          <div className="snmFace">
            <div className="snmScreen">
              <span className="snmScreenTop">
                {approved ? "Sent to" : "Sending to"}
                {approved ? <Check size={18} strokeWidth={3} className="snmOk" /> : <LoaderCircle size={16} className="snmSpin" />}
              </span>
              <span className="snmEnd">
                <span>…</span>
                {[...end].map((c, i) => (
                  <span key={i} style={{ animationDelay: `${500 + i * 90}ms` }}>
                    {c}
                  </span>
                ))}
              </span>
            </div>
            <div className="snmKeys">
              {Array.from({ length: 6 }, (_, i) => (
                <i key={i} />
              ))}
            </div>
          </div>
        </div>
      </div>
      <h1 ref={title} tabIndex={-1}>
        {approved ? "Sent" : "Sending"} {amount}
      </h1>
      <div className="snmTo">
        To {name && <b>{name}</b>} <b className="snmMono">…{end}</b>
      </div>
      <div className="snmStatus">
        <span aria-live="polite">{approved ? "Done" : status}</span>
        {!approved && seconds !== undefined && <span aria-hidden> {seconds} s</span>}
      </div>
    </div>
  );
}

export function SentTicket({
  amount,
  symbol,
  to,
  name,
  at,
  hash,
  demo,
  close,
}: {
  amount: string;
  symbol: string;
  to: string;
  name?: string;
  /** When it went through (ms). */
  at: number;
  /** The transaction, for its BscScan link (live only). */
  hash?: string;
  demo: boolean;
  close: () => void;
}) {
  const title = useTitleFocus();
  return (
    <div className="sndBody sndDone snmSent" role="status">
      <h1 ref={title} tabIndex={-1}>
        Sent {amount}
      </h1>
      <div className="snmSub">Only you and the recipient can see the amount.</div>
      <div className="snmTicket">
        <div className="snmRoute">
          <span className="snmPill">
            <Check size={13} strokeWidth={3} aria-hidden /> Sent
          </span>
          <TokenIcon symbol={symbol} size={56} color={tokens.find((t) => t.symbol === symbol)?.color} />
          <ArrowRight size={22} aria-hidden />
          <span className="snmChip">…{lastSix(to)}</span>
        </div>
        <div className="snmFacts">
          <strong>{name ? `To ${name}` : "Private transfer"}</strong>
          <span className="sndAddress">{to}</span>
          <span>{new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</span>
        </div>
      </div>
      <TxLink hash={hash} showHash className="txBlock" />
      {demo && <p className="sndNote">This is the demo wallet, so no real funds moved.</p>}
      <footer className="sndFoot">
        <button type="button" className="primary" onClick={close}>
          Done
        </button>
      </footer>
    </div>
  );
}
