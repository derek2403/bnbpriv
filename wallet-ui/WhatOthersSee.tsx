"use client";
// "What others can see": the plain facts about what an onlooker finds for this wallet on the public chain, with a
// way to look for yourself. On BscScan the main address shows plain BNB (and any token still public there); the
// private tokens are Zama confidential tokens (ERC-7984), which BscScan doesn't list as BEP-20 holdings. Their
// transfers are still public events: the token and both addresses show, the amount is encrypted. Shielding and
// unshielding amounts are public, because public tokens go in or come out.
import { useState } from "react";
import { ChevronDown, Eye, EyeOff, ExternalLink } from "lucide-react";

/** BscScan for BNB Smart Chain testnet (chain 97). */
export const TESTNET_EXPLORER = "https://testnet.bscscan.com";
export const explorerAddressUrl = (address: string, base = TESTNET_EXPLORER) => `${base}/address/${address}`;

const FACTS: { visible: boolean; title: string; text: string }[] = [
  {
    visible: true,
    title: "Plain BNB",
    text: "On BscScan your address shows its BNB balance, and any token you hold in the open (not yet shielded).",
  },
  {
    visible: false,
    title: "Your private balance",
    text: "Private tokens use the ERC-7984 confidential standard. BscScan doesn't list them as BEP-20 tokens, so they're not in your holdings there.",
  },
  {
    visible: true,
    title: "That a private transfer happened",
    text: "Each transfer shows the token and the two addresses. The amount is encrypted: only the sender and the recipient can read it.",
  },
  {
    visible: true,
    title: "Shield and unshield amounts",
    text: "Moving tokens into or out of your private balance shows how much, because public tokens go in or come out.",
  },
  {
    visible: false,
    title: "Your app sub-wallets",
    text: "Each app uses its own sub-wallet, funded through the privacy relay, so nothing on-chain points from it to this address. If you continue a transfer before many people have used the relay, or use an app with your main account, the link is easier to guess.",
  },
];

export default function WhatOthersSee({
  address,
  onPublicView,
  explorerBase = TESTNET_EXPLORER,
  collapsible = true,
  defaultOpen = false,
}: {
  /** The main address, for the BscScan link. Without it the link is hidden. */
  address?: string;
  /** Opens the wallet's own public view (what sits at the address in the open). Without it the link is hidden. */
  onPublicView?: () => void;
  explorerBase?: string;
  /** Folds to its title line; off for a page that is only this. */
  collapsible?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(!collapsible || defaultOpen);
  const body = (
    <>
      <ul className="wosList">
        {FACTS.map((f) => (
          <li key={f.title} className={f.visible ? "wosPublic" : "wosHidden"}>
            <span className="wosMark" aria-hidden>
              {f.visible ? <Eye size={15} /> : <EyeOff size={15} />}
            </span>
            <span className="wosText">
              <strong>
                {f.title}
                <em>{f.visible ? "Public" : "Hidden"}</em>
              </strong>
              <small>{f.text}</small>
            </span>
          </li>
        ))}
      </ul>
      {(onPublicView || address) && (
        <div className="wosLinks">
          {onPublicView && (
            <button type="button" className="wosLink" onClick={onPublicView}>
              <Eye size={16} />
              See your public view
            </button>
          )}
          {address && (
            <a
              className="wosLink"
              href={explorerAddressUrl(address, explorerBase)}
              target="_blank"
              rel="noopener noreferrer"
              title="Opens BscScan in a new tab, directly (not through the mixnet)"
            >
              <ExternalLink size={16} />
              Open on BscScan
            </a>
          )}
        </div>
      )}
      {address && <p className="wosFoot">BscScan opens in a new tab directly, not through the mixnet.</p>}
    </>
  );

  return (
    <section className="dkCard wosCard" aria-label="What others can see">
      {collapsible ? (
        <button type="button" className="wosHead" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="dkLabel">What others can see</span>
          <ChevronDown size={18} className="wosChevron" aria-hidden />
        </button>
      ) : (
        <div className="wosHead">
          <span className="dkLabel">What others can see</span>
        </div>
      )}
      {open && body}
    </section>
  );
}
