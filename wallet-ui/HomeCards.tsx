"use client";
// Home's toy pieces (direction C, home.css prefix dk): the private and public balances as a vault and coins, the gas
// account as a fuel gauge beside its row, the total balance's split as a meter with a legend, and the Nym status (a card
// in the sidebar, a chip on Home). Objects are aria-hidden; every number is plain text next to them, masked while
// balances are hidden.
import type { CSSProperties } from "react";
import { ShieldCheck } from "lucide-react";

import { GasRow, useGasAccount } from "./GasCard";
import { Coins, Gauge, Vault } from "./Objects";
import { MODE_NAME } from "./NetworkPanel";
import { useNetworkMode, useTunnel } from "./nym/hooks";
import { mask, useHideBalances } from "./privacy";
import { coreMode, nymAvailable } from "./snap";
import { Chip, Meter } from "./Surfaces";
import { usd } from "./data";

const vars = (v: Record<string, string | number>) => v as CSSProperties;
const short = (address: string) => (address ? `${address.slice(0, 6)}…${address.slice(-4)}` : "");

export interface BalancePart {
  label: string;
  usd: number;
  /** A meaning colour: mint private, butter public, sky accounts, berry positions. */
  color: "mint" | "butter" | "sky" | "berry";
  /** Not read yet: the legend says "…", never a made-up $0.00. */
  unknown?: boolean;
  /** Listed even at $0.00 (private and public); the others only when they hold something. */
  always?: boolean;
}

/**
 * The total balance's parts as a bar of slabs and a legend. The bar is decorative (and draws equal slabs while
 * balances are hidden, Meter); the legend is the real text. Its text reads "Private $5,688.58 · Public $250.28 · …"
 * (the separators are there for anything that reads the text, hidden on screen), as the old one-line breakdown did.
 */
export function BalanceSplit({ parts }: { parts: BalancePart[] }) {
  const { hidden } = useHideBalances();
  // While balances are hidden every part is listed (and drawn as an equal slab), so neither the legend nor the bar
  // tells which kinds hold money.
  const legend = hidden ? parts : parts.filter((p) => p.always || p.usd !== 0);
  return (
    <div className="dkSplit">
      <Meter parts={parts.map((p) => ({ label: p.label, value: p.unknown ? 0 : p.usd, color: p.color }))} legend={false} />
      <dl className="meterLegend dkLegend" data-testid="balance-breakdown" aria-label="Total balance by kind" style={vars({ "--cols": Math.min(4, legend.length) })}>
        {legend.map((p, i) => (
          <div key={p.label}>
            <dt>
              {i > 0 && (
                <span className="dkSep" aria-hidden>
                  ·{" "}
                </span>
              )}
              <i style={vars({ "--c": `var(--${p.color})` })} aria-hidden />
              {p.label}
            </dt>{" "}
            <dd>{p.unknown ? "…" : mask(hidden, usd(p.usd))}</dd>
            {i < legend.length - 1 && " "}
          </div>
        ))}
      </dl>
    </div>
  );
}

/** How many coins to draw: a rough size of the public balance, the same three while balances are hidden. */
function coinStacks(value: number, hidden: boolean) {
  if (hidden) return 3;
  if (value <= 0) return 1;
  return Math.max(1, Math.min(5, Math.round(Math.log10(value + 1))));
}

/**
 * The private balance in a vault and the public one as coins, side by side: the hero of Home. Unshield and Shield
 * move between them (the Shield page, on its tab).
 */
export function VaultPlate({
  privateUsd,
  publicUsd,
  address,
  loading,
  publicKnown,
  compact,
  onShield,
  onUnshield,
}: {
  privateUsd: number;
  publicUsd: number;
  /** The main account's address, where the public balance sits. */
  address: string;
  /** Live: the private balance's first read is still under way. */
  loading: boolean;
  /** The public balances have been read. */
  publicKnown: boolean;
  /** Phone and extension: smaller objects, shorter lines. */
  compact: boolean;
  onShield: () => void;
  onUnshield: () => void;
}) {
  const { hidden } = useHideBalances();
  const privText = loading ? "…" : mask(hidden, usd(privateUsd));
  const pubText = publicKnown ? mask(hidden, usd(publicUsd)) : "…";
  return (
    <section className="dkCard dkVaults" aria-label="Private and public balances">
      <div className="dkVaultCol">
        <Chip kind="private" />
        <div className="dkObj">
          <Vault amount={loading ? "…" : usd(privateUsd)} size={compact ? 0.56 : 0.86} tilt={!compact} />
        </div>
        <strong className="dkVaultAmt">{privText}</strong>
        <p>{compact ? "Encrypted with Zama" : "Encrypted with Zama. Only you can read it."}</p>
        <button type="button" className="key sm wide" onClick={onUnshield}>
          Unshield
        </button>
      </div>
      <hr aria-hidden />
      <div className="dkVaultCol">
        <Chip kind="public" />
        <div className="dkObj coins">
          <Coins stacks={coinStacks(publicUsd, hidden)} size={compact ? 0.72 : 1} />
        </div>
        <strong className="dkVaultAmt">{pubText}</strong>
        <p>{compact ? "Visible on-chain" : `At ${short(address)}. Anyone can see it.`}</p>
        <button type="button" className="key sm wide primary" onClick={onShield}>
          <ShieldCheck size={16} aria-hidden />
          Shield
        </button>
      </div>
    </section>
  );
}

/** The credit that fills the gauge: a typical top-up. */
const GAS_FULL_USD = 5;

/**
 * The gas account as a fuel gauge, beside the row that says what pays network fees (GasRow: the BNB at the main
 * address and the gas account's credit, with Top up).
 */
export function GasPlate({ refresh, changed, ready, compact }: { refresh: number; changed: () => void; ready: boolean; compact: boolean }) {
  const { account, available } = useGasAccount(refresh, ready);
  const credit = account?.balanceUsd;
  return (
    <section className="dkCard dkGas">
      <div className="dkObj">
        <Gauge
          value={credit === undefined ? 0 : credit / GAS_FULL_USD}
          reading={!available ? "OFF" : credit === undefined ? "…" : usd(credit)}
          size={compact ? 0.48 : 0.9}
          tilt={!compact}
        />
      </div>
      <div className="dkGasText">
        <span className="dkLabel">Gas account</span>
        <small>Pays network fees when your BNB is short.</small>
        <GasRow refresh={refresh} changed={changed} ready={ready} />
      </div>
    </section>
  );
}

/** What the Nym status says, from the network mode and (live) the tunnel. */
function useNymStatus() {
  const mode = useNetworkMode();
  const tunnel = useTunnel();
  const live = coreMode() === "live" && nymAvailable();
  const nym = mode !== "fast";
  const line =
    mode === "fast"
      ? "Fast · every request goes straight from this device."
      : mode === "maximum"
        ? `${MODE_NAME.maximum} · all your traffic takes 3 mixnet hops.`
        : `${MODE_NAME.balanced} · your accounts' traffic takes 3 mixnet hops.`;
  const state = !nym
    ? ""
    : !live
      ? "Demo mode: sample data, nothing goes out."
      : tunnel.phase === "ready"
        ? "Connected"
        : tunnel.phase === "failed"
          ? "Couldn't reach the mixnet"
          : tunnel.phase === "probing"
            ? "Connected, checking the route…"
            : "Connecting…";
  const flowing = nym && (!live || tunnel.phase === "ready" || tunnel.phase === "probing");
  return { nym, line, state, flowing, failed: live && tunnel.phase === "failed" };
}

/** The sidebar's Nym card: the network privacy mode, what it means, and the tunnel's state (live). */
export function NymCard() {
  const s = useNymStatus();
  return (
    <div className={`dkNym${s.nym ? "" : " off"}${s.failed ? " failed" : ""}`} role="group" aria-label="Network privacy">
      <b>
        <span className="dkNymMark" aria-hidden>
          <i />
          <i />
          <i />
        </span>
        {s.nym ? "Through Nym" : "Direct, no Nym"}
      </b>
      <p>{s.line}</p>
      {s.state && <p className="dkNymState">{s.state}</p>}
      <div className={`dkRoute${s.flowing ? " on" : ""}`} aria-hidden>
        <i />
        <u />
        <i />
        <u />
        <i />
        <u />
        <i />
        <u />
        <i />
      </div>
    </div>
  );
}

/** Home's chip for the same thing: "Through Nym" (or "Direct" in Fast). */
export function NymChip({ short: brief = false }: { short?: boolean }) {
  const s = useNymStatus();
  if (!s.nym)
    return (
      <Chip kind="neutral" size={brief ? "md" : "lg"} className="dkNymChip">
        Direct
      </Chip>
    );
  return (
    <Chip kind="nym" size={brief ? "md" : "lg"} className="dkNymChip">
      {brief ? "Nym" : "Through Nym"}
    </Chip>
  );
}
