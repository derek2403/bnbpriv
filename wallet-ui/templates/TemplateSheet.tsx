"use client";
// TEMPLATE: a confirmation sheet in direction C. Copy it together with TemplateScreen.tsx (see README.md).
//
// Nothing in the app imports this file. apps/web's tsconfig includes wallet-ui/templates, so `tsc --noEmit` in apps/web
// (and the root `npm run typecheck`) fails here if a component's props change. Keep it compiling.
//
// What this shows (docs/UI-GUIDELINES.md, "3D objects", "Motion" and "Privacy"):
// - A sheet is Dialog.tsx: a centred plate on wide screens, a bottom sheet with a grab bar under 700 px. Don't build
//   your own <dialog> unless you need what ConfirmSheet needs (its own focus and cancel rules).
// - The confirmation is a printed Receipt, the one object of the sheet. Its rows are real text (a <dl>); the printer
//   strip, torn edge, route drawing and stamp are decoration and aria-hidden.
// - Confirm is armed with useArmed + .armKey: it can't be pressed while the receipt prints, so a double tap on the
//   screen's own "Review" key can never confirm something unseen. The wait stays under reduced motion (it is a safety
//   rule); only the sweep and the printing are not drawn.
// - Amounts on the sheet are NOT masked by Hide balances: this is what the user is about to sign, they must see it.
//   Hide balances masks what you hold (balances, values, history), not the action being confirmed.
//
// Wallet signing requests already have a sheet: ConfirmSheet.tsx shows every request the core makes, with the real
// fee and privacy text. Use a sheet like this one for a screen's own "check, then go" step, never to replace that one.
import { useEffect, useState, type ReactNode } from "react";
import { Eye, EyeOff } from "lucide-react";

import Dialog from "../Dialog";
import { Key } from "../Keys";
import { Receipt, ReceiptAmount, ReceiptCut, ReceiptRow, cssVars, useArmed, useReducedMotion } from "../Objects";

/** Same timings as ConfirmSheet.tsx: Confirm arms once the paper is out (1.6 s), or after 0.8 s without motion. */
const ARM_MS = 800;
const PRINT_ARM_MS = 1600;
/** How long the paper takes to come out (objects.css .orPrinting, --dur-print plus the stamp). */
const PRINT_MS = 1950;

/** What the screen asks the user to confirm. Every string is plain words the screen already worked out. */
export interface TplReview {
  /** A new id for every review, so useArmed arms again (an old "armed" never carries over). */
  id: string;
  /** The sheet's title and accessible name: what it does, with the amount ("Unshield 25 USDC"). */
  title: string;
  /** One word for the receipt's head ("UNSHIELD"). */
  word: string;
  /** The amount, exactly as it will be signed ("25 USDC"). */
  amount: string;
  /** A coin before the amount (a <TokenIcon/>); decorative. */
  icon?: ReactNode;
  /** One line under the amount: whether the amount is public or encrypted on-chain. */
  amountNote: string;
  /** Rows in order: From, To, Network fee… (labels in sentence case, values as text). */
  rows: { label: string; value: ReactNode }[];
  /** What anyone can see, and what stays private: both always shown, so nobody has to guess. */
  pub: string[];
  priv: string[];
  /**
   * The route strip: pass { to } only when the action really goes through the Nym mixnet (ConfirmSheet's routeOf
   * decides that from the request). A shield or unshield doesn't, so the template passes nothing.
   */
  route?: { from?: string; to: string; hops?: number };
}

/** "14:05", for the receipt's head line (decorative). */
const clock = (d: Date) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

export default function TemplateSheet({
  review,
  onConfirm,
  onCancel,
}: {
  review: TplReview;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  // Reduced motion: the receipt shows at once (no printing) and Confirm still waits ARM_MS.
  const reduced = useReducedMotion();
  const armMs = reduced ? ARM_MS : PRINT_ARM_MS;
  // False for armMs after the sheet opens or review.id changes. Pair with .armKey and data-arming (objects.css).
  const armed = useArmed(armMs, review.id);
  const [printing, setPrinting] = useState(!reduced);
  const [printedAt] = useState(() => new Date());
  useEffect(() => {
    if (!printing) return;
    const t = setTimeout(() => setPrinting(false), PRINT_MS);
    return () => clearTimeout(t);
  }, [printing]);

  return (
    // Dialog: title (also its aria-label), close (Escape, the X key, a press on the backdrop), className for your own
    // rules. Focus lands on the X key, never on Confirm, so an Enter meant for the screen behind can't confirm.
    <Dialog title={review.title} close={onCancel} className="tplSheet">
      <Receipt
        printing={printing && !reduced}
        label={armed || reduced ? "Check, then confirm" : "Printing…"}
        count="1 of 1"
        head={[`SNAP! · ${review.word}`, clock(printedAt)]}
        route={review.route ?? false}
      >
        <ReceiptAmount icon={review.icon} sub={review.amountNote}>
          {review.amount}
        </ReceiptAmount>
        <ReceiptCut />
        {/* Rows are a real description list: screen readers read "From, Your public balance". */}
        <dl className="orRows">
          {review.rows.map((row) => (
            <ReceiptRow key={row.label} label={row.label}>
              {row.value}
            </ReceiptRow>
          ))}
          {/* The stamp is decoration; the row's own text says the same thing. */}
          <ReceiptRow label="Signatures" stamp={"1 sig\nready"}>
            1 signature
          </ReceiptRow>
        </dl>
        <ReceiptCut />
        {/* Public in butter, private in mint (objects.css .orPriv): the words say it too, colour is never alone. */}
        <div className="orPriv">
          <div className="pub">
            <b>
              <Eye aria-hidden /> Public
            </b>
            {review.pub.join(" ")}
          </div>
          <div className="prv">
            <b>
              <EyeOff aria-hidden /> Stays private
            </b>
            {review.priv.length ? review.priv.join(" ") : "Nothing in this step is hidden."}
          </div>
        </div>
      </Receipt>

      <div className="tplSheetKeys">
        <Key size="lg" onClick={onCancel}>
          Cancel
        </Key>
        {/* aria-disabled, not disabled: it keeps its place in the tab order while it waits. data-arming draws the
            sweep and blocks the pointer; the onClick guard blocks the keyboard. */}
        <Key
          variant="primary"
          size="lg"
          className="armKey"
          data-arming={armed ? undefined : ""}
          aria-disabled={!armed}
          style={cssVars({ "--arm-ms": `${armMs}ms` })}
          onClick={() => armed && onConfirm()}
        >
          Confirm
        </Key>
      </div>
    </Dialog>
  );
}
