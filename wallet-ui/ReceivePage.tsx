"use client";
// Receive, as a full page in three tabs: the main address (with a QR code), private receive (one-time addresses
// that bring payments into the private balance through the relay) and payment requests.
import { useEffect, useState } from "react";
import { ArrowLeft, Check, Copy, Share2, ShieldCheck } from "lucide-react";

import PrivateReceive from "./PrivateReceive";
import Qr from "./Qr";
import RequestPanel from "./RequestPanel";
import { coreMode, getSnap } from "./snap";
import { Chip } from "./Surfaces";

export type ReceiveTab = "address" | "private" | "request";
const tabs: { id: ReceiveTab; label: string }[] = [
  { id: "address", label: "Address" },
  { id: "private", label: "Private" },
  { id: "request", label: "Request" },
];

/**
 * An address in two halves that each stay whole, so a narrow screen breaks it in the middle (0x1234…|…abcd) instead
 * of leaving two characters alone on the second line. Copying it still gives the whole address.
 */
export function AddressText({ address, className = "rcvAddress" }: { address: string; className?: string }) {
  const half = Math.ceil(address.length / 2);
  return (
    <p className={className}>
      <span>{address.slice(0, half)}</span>
      <wbr />
      <span>{address.slice(half)}</span>
    </p>
  );
}

/** Copies text, and says so for two seconds. */
export function useCopy() {
  const [copied, setCopied] = useState("");
  async function copy(text: string, what = text) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      setTimeout(() => setCopied((c) => (c === what ? "" : c)), 2000);
    } catch {}
  }
  return { copied, copy };
}

/** The system share sheet, where there is one (phones). Elsewhere nothing: a Copy button sits beside it. */
export function ShareButton({ text, title, label = "Share" }: { text: string; title: string; label?: string }) {
  if (typeof navigator === "undefined" || !("share" in navigator)) return null;
  return (
    <button type="button" className="key rcvButton" onClick={() => void navigator.share({ title, text }).catch(() => {})}>
      <Share2 size={17} />
      {label}
    </button>
  );
}

function AddressTab({ shield }: { shield: () => void }) {
  const [address, setAddress] = useState("");
  const { copied, copy } = useCopy();
  useEffect(() => {
    void getSnap().then((s) => setAddress(s.keys.address()), () => {});
  }, []);
  const live = coreMode() === "live";
  return (
    <div className="rcvPanel">
      <div className="rcvQr">
        <span className="rcvQrHead" aria-hidden>
          <b>SNAP!</b>
          <Chip kind="public">Public address</Chip>
        </span>
        {address ? <Qr text={address} label="QR code of your address" /> : <span className="rcvQrWait" />}
      </div>
      {address ? <AddressText address={address} /> : <p className="rcvAddress">Loading…</p>}
      <div className="rcvButtons">
        <button type="button" className="key rcvButton" disabled={!address} onClick={() => void copy(address)}>
          {copied ? <Check size={17} /> : <Copy size={17} />}
          {copied ? "Copied" : "Copy address"}
        </button>
        {address && <ShareButton text={address} title="My SNAP! address" />}
      </div>
      <p className="sndNote">
        {live
          ? "Your everyday address on BNB testnet. Anyone can see who pays it; private tokens keep the amount hidden. Public tokens sent here stay public until you make them private."
          : "Demo identifier only. This wallet can't receive funds in demo mode."}
      </p>
      <button type="button" className="key ghost rcvLink" onClick={shield}>
        <ShieldCheck size={17} />
        Make public tokens private
      </button>
    </div>
  );
}

export default function ReceivePage({
  back,
  shield,
  changed,
  initial = "address",
}: {
  back: () => void;
  /** Opens the Shield page. */
  shield: () => void;
  /** Called after anything that moves balances. */
  changed: () => void;
  initial?: ReceiveTab;
}) {
  const [tab, setTab] = useState<ReceiveTab>(initial);
  return (
    <section className="dkCard snd">
      <div className="sndBody rcv">
        <header className="sndHead">
          <button type="button" className="key icon sm sndBack" aria-label="Back" onClick={back}>
            <ArrowLeft size={20} />
          </button>
          <div>
            <h1>Receive</h1>
          </div>
        </header>
        <p className="rcvSummary">Share your address, a private one-time address, or a link that asks for an amount.</p>
        <div className="rcvTabs" role="tablist" aria-label="How to receive">
          {tabs.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
        {tab === "address" && <AddressTab shield={shield} />}
        {tab === "private" && <PrivateReceive changed={changed} />}
        {tab === "request" && <RequestPanel />}
      </div>
    </section>
  );
}
