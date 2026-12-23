"use client";
// A transaction's link to BscScan: a small "BscScan ↗" after a result, an activity row or a transfer line. Live only:
// demo mode makes up its hashes, so a link would open a page that doesn't exist. Several transactions (a split batch, a
// move of several tokens) get one link each, named by their short hash. Opening it is a plain link from the browser,
// not through Nym (the title says so); nothing is fetched from BscScan before a click. Styles: txlink.css.
import { useSyncExternalStore } from "react";
import { ExternalLink } from "lucide-react";
import { explorerTxUrl } from "@snap/utils/mock";

import { coreMode } from "./snap";
import "./txlink.css";

export const TX_LINK_TITLE = "Opens bscscan.com directly (not through Nym)";

const noop = () => () => {};
/** Whether explorer links show: live mode only (read on the client; none while rendering on the server). */
export function useExplorerLinks(): boolean {
  return useSyncExternalStore(noop, () => coreMode() === "live", () => false);
}

const short = (h: string) => `${h.slice(0, 6)}…${h.slice(-4)}`;

/** The distinct transaction hashes among `list`, in order (unset and malformed ones dropped). */
export function txHashes(...list: (string | null | undefined | readonly (string | null | undefined)[])[]): string[] {
  const out: string[] = [];
  for (const x of list.flat()) if (x && explorerTxUrl(x) && !out.some((h) => h.toLowerCase() === x.toLowerCase())) out.push(x);
  return out;
}

function One({ hash, text }: { hash: string; text: string }) {
  return (
    <a className="txLink" href={explorerTxUrl(hash)} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" title={TX_LINK_TITLE} data-tx={hash}>
      {text}
      <ExternalLink size={11} aria-hidden />
    </a>
  );
}

export default function TxLink({
  hash,
  hashes,
  links,
  label = "BscScan",
  showHash = false,
  before,
  className = "",
}: {
  hash?: string | null;
  /** Several transactions of one action: one link each. `hash` may be one of them. */
  hashes?: readonly (string | null | undefined)[];
  /** Named transactions of one action (a relay transfer's deposit and withdrawal): one link each, by name. */
  links?: readonly { hash?: string | null; label: string }[];
  /** The link's words (one transaction). */
  label?: string;
  /** Show the short hash before the link (one transaction). */
  showHash?: boolean;
  /** Text shown before the link, only when it shows (a separator such as " · "). */
  before?: string;
  className?: string;
}) {
  const live = useExplorerLinks();
  if (links) {
    const named = links.filter((l): l is { hash: string; label: string } => !!l.hash && !!explorerTxUrl(l.hash));
    if (!live || !named.length) return null;
    return (
      <>
        {before}
        <span className={`txLinks ${className}`.trim()}>
          <span className="txLinksLabel">{label}:</span>
          {named.map((l) => (
            <One key={`${l.label}:${l.hash}`} hash={l.hash} text={l.label} />
          ))}
        </span>
      </>
    );
  }
  const list = txHashes(hashes ?? [], hash);
  if (!live || !list.length) return null;
  return (
    <>
      {before}
      <span className={`txLinks ${className}`.trim()}>
        {list.length === 1 ? (
          <>
            {showHash && <code className="txHash">{short(list[0]!)}</code>}
            <One hash={list[0]!} text={label} />
          </>
        ) : (
          <>
            <span className="txLinksLabel">{label}:</span>
            {list.map((h) => (
              <One key={h} hash={h} text={short(h)} />
            ))}
          </>
        )}
      </span>
    </>
  );
}

/** A relay transfer's transactions: its deposit (or sweep), once sent its withdrawal, and for BNB its unwrap to BNB. */
export function RelayTxLinks({
  ticket,
  status,
  before,
  className = "txBlock",
}: {
  ticket?: { hash?: string } | null;
  status?: { hash?: string; withdrawHash?: string; nativeHash?: string } | null;
  before?: string;
  className?: string;
}) {
  return (
    <TxLink
      before={before}
      className={className}
      links={[
        { hash: status?.hash ?? ticket?.hash, label: "Deposit" },
        { hash: status?.withdrawHash, label: "Withdrawal" },
        { hash: status?.nativeHash, label: "To BNB" },
      ]}
    />
  );
}
