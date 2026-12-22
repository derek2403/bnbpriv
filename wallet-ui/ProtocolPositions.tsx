"use client";
// Platform positions on Home: what each in-app platform (PancakeSwap, Aster, Venus, Predict.fun, Flap) holds for
// you, one row per position, with the sub-wallet it sits in. A row opens that app. Values follow Hide balances.
// Takes the core's PlatformPosition (utils/src/protocols/positions.ts) as is. Test money (the platform's own faucet
// money) shows, marked "Test", but stays out of the total, as the core's countedTotals does. Riskiest first.
import { ChevronRight } from "lucide-react";

import { apps } from "./apps/catalog";
import { usd, signedPct } from "./data";
import { AppImage } from "./Icons";
import { MASK, mask, useHideBalances } from "./privacy";

/**
 * What a row needs: a structural subset of the core's PlatformPosition, so those pass straight in. `venue` is the
 * app id in apps/catalog.ts and images.ts.
 */
export interface HomePosition {
  id: string;
  venue: string;
  /** What it is, e.g. "USDC supplied", "BTCUSDT long", "Fed chair: Yes". */
  label: string;
  /** The sub-wallet's index (named through `subWalletName`), or a name already. */
  subWallet: number | string;
  /** Null when there is no price for it. Negative for debt. */
  valueUsd: number | null;
  pnlUsd?: number | null;
  /** 0 to 1: how close to liquidation (1 = liquidated). */
  risk?: number;
  /** The platform's own faucet money: shown, kept out of the total. */
  testOnly?: boolean;
  debt?: boolean;
}

/** A platform that couldn't be read (the core's PlatformReadError). */
export interface HomePositionError {
  venue: string;
  message: string;
}

/** Above this the risk bar turns red and the row says so. */
export const HIGH_RISK = 0.75;

const appName = (venue: string) => apps.find((a) => a.id === venue)?.name ?? venue;

function pnlText(pnl: number, value: number | null) {
  const cost = value != null ? Math.abs(value - pnl) : 0;
  const pct = cost > 0 ? ` (${signedPct((pnl / cost) * 100)})` : "";
  return `${pnl > 0 ? "+" : ""}${usd(pnl)}${pct}`;
}

const defaultName = (p: HomePosition) => (typeof p.subWallet === "string" ? p.subWallet : `Account ${p.subWallet + 1}`);

export default function ProtocolPositions<P extends HomePosition>({
  positions,
  open,
  loading = false,
  errors = [],
  subWalletName = defaultName,
  title = "On platforms",
}: {
  positions: readonly P[];
  /** Opens the app at this venue (its sub-wallet). */
  open: (venue: string, position: P) => void;
  /** Still reading: shows placeholders when there is nothing yet. */
  loading?: boolean;
  /** Platforms that couldn't be read this time. */
  errors?: readonly HomePositionError[];
  /** The sub-wallet's name for a row, e.g. its account name ("Venus wallet"). */
  subWalletName?: (position: P) => string;
  title?: string;
}) {
  const { hidden } = useHideBalances();
  if (!positions.length && !loading && !errors.length) return null;

  const sorted = [...positions].sort(
    (a, b) => (b.risk ?? 0) - (a.risk ?? 0) || (b.valueUsd ?? 0) - (a.valueUsd ?? 0),
  );
  // As the core's countedTotals: test money is left out; unknown values count as 0.
  const total = positions.reduce((sum, p) => sum + (p.testOnly ? 0 : (p.valueUsd ?? 0)), 0);
  const anyTest = positions.some((p) => p.testOnly);
  const allTest = positions.length > 0 && positions.every((p) => p.testOnly);

  return (
    <section className="dkCard ppCard" aria-label={title}>
      <div className="ppHead">
        <div>
          <span className="dkLabel">{title}</span>
          {positions.length > 0 && !allTest && <strong className="ppTotal">{mask(hidden, usd(total))}</strong>}
        </div>
        {positions.length > 0 && (
          <small className="ppCount">
            {positions.length} position{positions.length === 1 ? "" : "s"}
          </small>
        )}
      </div>
      {anyTest && (
        <p className="ppNote">
          Marked “Test”: the platform’s own test money, not a real market price. {allTest ? "Nothing to total yet." : "Left out of the total."}
        </p>
      )}
      {errors.length > 0 && (
        <ul className="ppErrors">
          {errors.map((e, i) => (
            <li key={`${e.venue}-${i}`}>
              <strong>{appName(e.venue)}:</strong> {e.message}
            </li>
          ))}
        </ul>
      )}
      <ul className="ppList">
        {sorted.map((p) => {
          const name = appName(p.venue);
          const risky = (p.risk ?? 0) >= HIGH_RISK;
          const pnl = p.pnlUsd ?? null;
          return (
            <li key={p.id}>
              <button type="button" className="ppRow" title={`Open ${name}`} onClick={() => open(p.venue, p)}>
                <AppImage id={p.venue} name={name} size={36} />
                <span className="ppMain">
                  <strong className="ppLabel">{p.label}</strong>
                  <small>
                    {p.testOnly && <em className="ppTest">Test</em>}
                    {name} · {subWalletName(p)}
                  </small>
                  {p.risk != null && p.risk > 0 && (
                    <span
                      className={`ppRisk${risky ? " high" : ""}`}
                      role="meter"
                      aria-label="Liquidation risk"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(p.risk * 100)}
                      title={`${Math.round(p.risk * 100)}% of the way to liquidation`}
                    >
                      <i style={{ width: `${Math.min(100, Math.max(4, p.risk * 100))}%` }} />
                    </span>
                  )}
                </span>
                <span className="ppValue">
                  <strong>{p.valueUsd == null ? "No price" : mask(hidden, usd(p.valueUsd))}</strong>
                  {pnl != null && (
                    <small className={pnl > 0 ? "gain" : pnl < 0 ? "loss" : ""}>{hidden ? MASK : pnlText(pnl, p.valueUsd)}</small>
                  )}
                  {risky && <small className="ppRiskText">Near liquidation</small>}
                </span>
                <ChevronRight size={18} className="ppGo" aria-hidden />
              </button>
            </li>
          );
        })}
        {!positions.length &&
          loading &&
          [0, 1].map((i) => (
            <li key={i} className="ppSkeleton" aria-hidden>
              <span className="ppDot" />
              <span className="ppBars">
                <i />
                <i />
              </span>
            </li>
          ))}
      </ul>
    </section>
  );
}
