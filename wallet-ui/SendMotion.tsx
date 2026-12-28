"use client";
// What Send shows once the user has confirmed: Hansen's payment terminal (Objects.tsx Terminal, send.css snm) that
// takes a card and shows the last 6 characters of the address being paid, with the steps it goes through under it
// (SendingScene), then a ticket of what was sent (SentTicket). Both move with CSS only and hold still under
// prefers-reduced-motion. While balances are hidden the amount in their titles is masked.
import { useEffect, useRef } from "react";
import { ArrowRight, Check, LoaderCircle } from "lucide-react";

import { tokens } from "./data";
import { TokenIcon } from "./Icons";
import { Terminal, cssVars, useArmed, useReducedMotion } from "./Objects";
import { mask, useHideBalances } from "./privacy";
import TxLink from "./TxLink";

/** The end of an address, as the terminal and the ticket show it. */
export const lastSix = (address: string) => address.slice(-6);

/** How long the terminal shows its tick before the ticket. */
export const APPROVED_MS = 1100;

/** How long the ticket takes to land (send.css snmTicket); its Done key waits for it. */
const TICKET_MS = 600;

/** The form (and its focused button) is gone when these show, so focus moves to the new title. */
function useTitleFocus() {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return title;
}

/** "25 USDC" with the number masked while balances are hidden. */
function amountText(amount: string, hidden: boolean) {
  const at = amount.lastIndexOf(" ");
  return at < 0 ? mask(hidden, amount) : `${mask(hidden, amount.slice(0, at))}${amount.slice(at)}`;
}

/** Where a send is: hiding the amount, on its way (through Nym when it goes that way), confirming on BNB Chain. */
export type SendPhase = 0 | 1 | 2;

export function SendingScene({
  amount,
  to,
  name,
  approved,
  status,
  seconds,
  phase = 0,
  viaNym = false,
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
  /** Which of the three steps is running. */
  phase?: SendPhase;
  /** The transaction goes through the Nym mixnet (the middle step says so). */
  viaNym?: boolean;
}) {
  const title = useTitleFocus();
  const { hidden } = useHideBalances();
  const end = lastSix(to);
  const steps = ["Encrypt", viaNym ? "Nym" : "Send", "BNB Chain"];
  return (
    <div className={`sndBody snmSending${approved ? " approved" : ""}`}>
      <Terminal>
        <div className="snmScreen">
          <span className="snmScreenTop">
            {approved ? "Sent to" : "Sending to"}
            {approved ? <Check size={18} strokeWidth={3} className="snmOk" /> : <LoaderCircle size={16} className="snmSpin" />}
          </span>
          <span className="snmEnd">
            <span>…</span>
            {[...end].map((c, i) => (
              // Typed in quickly, from the first frames: the recipient is the first thing the screen shows.
              <span key={i} style={cssVars({ "--d": `${120 + i * 60}ms` })}>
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
      </Terminal>
      <h1 ref={title} tabIndex={-1}>
        {approved ? "Sent" : "Sending"} {amountText(amount, hidden)}
      </h1>
      <div className="snmTo">
        To {name && <b>{name}</b>} <b className="snmMono">…{end}</b>
      </div>
      {/* The same steps as the status line below, drawn; the status line is what is read out. */}
      <div className="snmSteps" aria-hidden>
        {steps.map((s, i) => (
          <span key={s} className={`snmStep${approved || i < phase ? " ok" : i === phase ? " on" : ""}`}>
            <i />
            {s}
          </span>
        ))}
      </div>
      <div className="snmStatus">
        <span aria-live="polite">{approved ? "Done" : status}</span>
        {/* The counter only once it says something ("0 s" reads as stuck). */}
        {!approved && seconds !== undefined && seconds >= 1 && <span aria-hidden> {seconds} s</span>}
      </div>
    </div>
  );
}

/**
 * The done ticket on its own (Pay, Shield): a plate with the coin going to where it went, then the facts, as the
 * Sent ticket shows. Decorative parts are aria-hidden; the facts are text.
 */
export function DoneTicket({
  pill,
  symbol,
  lock = false,
  end,
  title,
  detail,
  at,
}: {
  /** "Paid", "Shielded". */
  pill: string;
  symbol: string;
  /** The coin wears the private lock (a private amount). */
  lock?: boolean;
  /** Where it went, short: "…dc79C8", "Private", "Public". */
  end: string;
  title: string;
  /** The full address, or a line about where it is now. */
  detail?: string;
  at: number;
}) {
  return (
    <div className="snmTicket">
      <div className="snmRoute">
        <span className="snmPill">
          <Check size={13} strokeWidth={3} aria-hidden /> {pill}
        </span>
        <TokenIcon symbol={symbol} size={52} color={tokens.find((t) => t.symbol === symbol)?.color} raised lock={lock} />
        <ArrowRight size={22} aria-hidden />
        <span className={end.startsWith("…") ? "snmChip" : "snmChip snmWord"}>{end}</span>
      </div>
      <div className="snmFacts">
        <strong>{title}</strong>
        {detail && <span className="sndAddress">{detail}</span>}
        <span>{new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</span>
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
  const { hidden } = useHideBalances();
  const reduced = useReducedMotion();
  // Done can't be pressed while the ticket is still landing.
  const ready = useArmed(reduced ? 0 : TICKET_MS);
  return (
    <div className="sndBody sndDone snmSent" role="status">
      <h1 ref={title} tabIndex={-1}>
        Sent {amountText(amount, hidden)}
      </h1>
      <div className="snmSub">Only you and the recipient can see the amount.</div>
      <div className="snmTicket">
        <div className="snmRoute">
          <span className="snmPill">
            <Check size={13} strokeWidth={3} aria-hidden /> Sent
          </span>
          <TokenIcon symbol={symbol} size={52} color={tokens.find((t) => t.symbol === symbol)?.color} raised lock />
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
        <button
          type="button"
          className="key primary lg wide armKey"
          data-arming={ready ? undefined : ""}
          aria-disabled={!ready}
          style={cssVars({ "--arm-ms": `${TICKET_MS}ms` })}
          onClick={() => ready && close()}
        >
          Done
        </button>
      </footer>
    </div>
  );
}
