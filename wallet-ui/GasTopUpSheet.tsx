"use client";
// The gas top-up's own confirmation sheet (ConfirmSheet.tsx shows it in place of its usual rows), laid out as a compact
// table: what it does and the amount as the heading, then one card of aligned rows (from, to, who signs, the network
// fee, the signatures), then what is public and what stays private. It only arranges what the core's request already
// says (utils gas.ts topUpIntent): nothing here decides what is signed, and nothing is worked out or estimated here.
// Another action that tops the gas account up first keeps the usual sheet, and so does a top-up whose words this file
// can't read.
import { useEffect, useRef, useState, type RefObject } from "react";
import { Check, Copy, Eye, EyeOff, Fuel, LoaderCircle } from "lucide-react";
import type { SignRequest } from "@snap/utils/mock";

import { FuelStrip } from "./Objects";

/** A top-up's request, read for this layout. */
export interface GasTopUp {
  /** The title's words before the amount: "Top up your gas account with". */
  lead: string;
  /** The amount, exactly as the core wrote it: "5 USDC". */
  amount: string;
  /** Where it comes from: "Your private balance". */
  from: string;
  /** Who gets it, with the address in full. */
  to: { name: string; address: string };
  /** Any other row of the request, shown as it is after From and To. */
  rest: { label: string; value: string }[];
}

/** "SNAP! gas station · 0x…": a name, then the address in full. */
const NAMED_ADDRESS = /^(.+?) · (0x[0-9a-fA-F]{40})$/;

/**
 * The request as a top-up's own sheet, or null for anything else. A top-up's plan has its transfer as the step named
 * "Top up" (the top-up another action puts first has a longer name), its rows say To, Amount and From, and its title
 * ends with the amount. When any of that is missing the usual sheet shows the request, so nothing is ever left out.
 */
export function gasTopUpOf(r: SignRequest): GasTopUp | null {
  const intent = r.intent;
  const rows = intent?.rows;
  if (!intent || !rows) return null;
  if (!intent.steps?.some((s) => s.label === "Top up" && s.functionName === "confidentialTransfer")) return null;
  const row = (label: string) => rows.find((x) => x.label === label);
  const amount = row("Amount");
  const from = row("From");
  const to = row("To");
  const station = to && NAMED_ADDRESS.exec(to.value);
  if (!amount?.value || !from?.value || !station || !intent.title.endsWith(` ${amount.value}`)) return null;
  return {
    lead: intent.title.slice(0, -amount.value.length).trimEnd(),
    amount: amount.value,
    from: from.value,
    to: { name: station[1]!, address: station[2]! },
    rest: rows.filter((x) => x !== amount && x !== from && x !== to),
  };
}

/**
 * The heading: what the sheet does, then the amount, large. Both are the one <h2>, so the sheet's name still reads
 * "Top up your gas account with 5 USDC".
 */
export function GasTopUpHead({ topUp, titleId, titleRef, waiting }: { topUp: GasTopUp; titleId: string; titleRef: RefObject<HTMLHeadingElement | null>; waiting: number }) {
  const cut = topUp.amount.lastIndexOf(" ");
  const number = cut > 0 ? topUp.amount.slice(0, cut) : topUp.amount;
  const unit = cut > 0 ? topUp.amount.slice(cut + 1) : "";
  // The fuel going in, one cell per dollar of USDC up to ten (decorative: the amount is the words above it). It has no
  // text, so the heading still reads "Top up your gas account with 5 USDC".
  const dollars = unit === "USDC" ? Number(number.replace(/,/g, "")) : NaN;
  const cells = Number.isFinite(dollars) && dollars > 0 ? Math.min(10, Math.max(0.5, Math.round(dollars * 2) / 2)) : 0;
  return (
    <div className="dialogTitle cfHead cfGasHead">
      <h2 id={titleId} ref={titleRef} tabIndex={-1}>
        <span className="cfGasLead">
          <span className="cfGasMark" aria-hidden>
            <Fuel size={15} />
          </span>
          {topUp.lead}
        </span>{" "}
        <span className="cfGasAmount">
          {number}
          {unit && (
            <>
              {" "}
              <span className="cfGasUnit">{unit}</span>
            </>
          )}
        </span>
        {cells > 0 && <FuelStrip used={cells} />}
      </h2>
      {waiting > 0 && <span className="cfCount">{`${waiting} more waiting`}</span>}
    </div>
  );
}

/**
 * An address in full, with a button that copies it. It is set in groups of four characters (the way a card number is),
 * the first and last group darker since those are what people compare, in two halves that each stay on one line: one
 * line where there is room, else two even ones. The groups are spacing only: the text is still the one unbroken address.
 */
function FullAddress({ address, of }: { address: string; of: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  // "0x" and four characters, then fours.
  const groups = [address.slice(0, 6), ...(address.slice(6).match(/.{1,4}/g) ?? [])];
  const half = Math.ceil(groups.length / 2);
  return (
    <span className="cfGasAddr">
      <small className="cfMono" translate="no">
        {[groups.slice(0, half), groups.slice(half)].map((part, h) => (
          <span key={h}>
            {part.map((g, i) => (
              <span key={i} className={(h === 0 && i === 0) || (h === 1 && i === part.length - 1) ? "cfGasEnd" : undefined}>
                {g}
              </span>
            ))}
          </span>
        ))}
      </small>
      <button
        type="button"
        className="cfGasCopy"
        aria-label={`Copy ${of}`}
        title={`Copy ${of}`}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(address);
            setCopied(true);
            clearTimeout(timer.current);
            timer.current = setTimeout(() => setCopied(false), 1400);
          } catch {}
        }}
      >
        {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
      </button>
      <span className="cfGasSaid" role="status">
        {copied ? "Address copied" : ""}
      </span>
    </span>
  );
}

/** The rows and the privacy panel. ConfirmSheet.tsx passes the words it worked out, the same ones its usual rows show. */
export function GasTopUpBody({
  topUp,
  signer,
  fee,
  quoting,
  signatures,
  pub,
  priv,
}: {
  topUp: GasTopUp;
  signer: { name: string; address: string };
  fee: { value: string; payer?: string };
  /** The sponsor's quote is still on its way: a spinner beside the estimate. */
  quoting: boolean;
  signatures: string;
  pub: string[];
  priv: string[];
}) {
  return (
    <>
      <div className="cfGasCard">
        <dl className="cfGasRows">
          <div>
            <dt>From</dt>
            <dd>{topUp.from}</dd>
          </div>
          <div>
            <dt>To</dt>
            <dd>
              {topUp.to.name}
              <FullAddress address={topUp.to.address} of={`the address of ${topUp.to.name}`} />
            </dd>
          </div>
          {topUp.rest.map((row) => (
            <div key={row.label}>
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          ))}
        </dl>
        <dl className="cfGasRows">
          <div>
            <dt>Signs with</dt>
            <dd>
              {signer.name}
              <FullAddress address={signer.address} of="the address that signs" />
            </dd>
          </div>
          <div>
            <dt>Network fee</dt>
            <dd className="cfFee" aria-busy={quoting}>
              <span>
                {fee.value}
                {quoting && <LoaderCircle size={13} className="cfSpin" aria-label="Getting the exact fee" />}
              </span>
              {fee.payer && <small>{fee.payer}</small>}
            </dd>
          </div>
          <div>
            <dt>Signatures</dt>
            <dd>{signatures}</dd>
          </div>
        </dl>
      </div>

      <div className="cfGasPrivacy">
        <section className="cfGasPublic">
          <h3>
            <Eye size={15} aria-hidden /> What&apos;s public
          </h3>
          <ul>
            {pub.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        </section>
        <section className="cfGasPrivate">
          <h3>
            <EyeOff size={15} aria-hidden /> What stays private
          </h3>
          {priv.length ? (
            <ul>
              {priv.map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          ) : (
            <p>Nothing in this step is hidden.</p>
          )}
        </section>
      </div>
    </>
  );
}
