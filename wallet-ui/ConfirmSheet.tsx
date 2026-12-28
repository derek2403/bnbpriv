"use client";
// Clear signing: the sheet the wallet core asks before every transaction or signature (SnapConfig.confirm, set in
// snap.ts). It shows what the screen said the action does (its intent), what becomes public and what stays private,
// who signs, the fee and how many signatures the action takes, and, under Details, the contract, function and
// arguments as decoded from the call itself. Requests wait in a queue and show one at a time. A bottom sheet on
// phones (and in the extension's side panel), a centered dialog on wide screens. Mounted once, in Wallet.tsx.
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ChevronDown, Eye, EyeOff, Info, LoaderCircle, TriangleAlert } from "lucide-react";
import { viaFor, type NetworkFee, type SignRequest, type SigningAccount, type Via } from "@snap/utils/mock";
import { tokens } from "./data";
import { mainFeePayer } from "./gas";
import { GasTopUpBody, GasTopUpHead, gasTopUpOf } from "./GasTopUpSheet";
import { TokenIcon } from "./Icons";
import { networkMode } from "./nym/mode";
import { Receipt, ReceiptAmount, ReceiptCut, ReceiptRow, cssVars, useArmed, useReducedMotion } from "./Objects";

// ------------------------------------------------------------------ the queue the core's hook feeds

interface Pending {
  id: number;
  request: SignRequest;
  resolve: (ok: boolean) => void;
}
let queue: Pending[] = [];
let seq = 0;
let mounted = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
const EMPTY: Pending[] = [];

/**
 * The core's confirmation hook (snap.ts passes it as SnapConfig.confirm): resolves true on Confirm, false on Cancel,
 * Escape or a tap outside. With no sheet on screen (locked, or before the wallet opens) it answers no, so nothing is
 * ever signed unseen.
 */
export function confirmRequest(request: SignRequest): Promise<boolean> {
  if (mounted === 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    queue = [...queue, { id: ++seq, request, resolve }];
    emit();
  });
}

function answer(id: number, ok: boolean) {
  const p = queue.find((x) => x.id === id);
  if (!p) return;
  queue = queue.filter((x) => x.id !== id);
  emit();
  p.resolve(ok);
}

// ------------------------------------------------------------------ plain words

/** How long after the sheet opens Confirm starts to work: the safety wait, and under motion until the receipt is out. */
const ARM_MS = 800;
const PRINT_ARM_MS = 1600;
/** When the receipt has finished printing, its stamp included (objects.css: --dur-print 1500 ms, stamp 50 ms + 400 ms). */
const PRINT_MS = 1950;

/**
 * How an account's transactions travel in the current network mode (the rule in utils routing.ts): the main account
 * through Nym only in Maximum, accounts in Balanced and Maximum, nothing in Fast. The demo follows the same rule, so it
 * draws what the live wallet would do.
 */
export function signerVia(kind: SigningAccount["kind"]): Via {
  if (typeof document === "undefined") return "direct";
  return viaFor(networkMode(), kind === "main" ? "main" : "account");
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const hostOf = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

/** wei → "0.000312" BNB: at most 6 decimals, never shown as 0 when it isn't. */
/** "$0.03", "less than $0.01": a gas-account charge in dollars, as the account sheets show theirs. */
function usdText(n: number): string {
  if (n > 0 && n < 0.01) return "less than $0.01";
  return n.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function bnb(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, "0").slice(0, 6).replace(/0+$/, "");
  if (whole === 0n && !frac && wei > 0n) return "less than 0.000001";
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/**
 * The main account acting for an in-app platform (ProtocolApp's "Use with my main account"): the core flags it
 * (SigningAccount.public), and what it signs is public and tied to the user, so the sheet says so.
 */
function isPublicMain(r: SignRequest): boolean {
  return r.account.kind === "main" && !!r.account.public;
}

export function accountName(a: SigningAccount, r?: SignRequest): string {
  switch (a.kind) {
    case "main":
      return r && isPublicMain(r) ? "Main account (public)" : "Main account";
    case "sub-wallet":
      return a.website ? `Account for ${hostOf(a.website)}` : a.label ? `Account “${a.label}”` : `Account ${a.index + 1}`;
    case "receive":
      return a.label ? `One-time address “${a.label}”` : `One-time address ${a.index + 1}`;
    default:
      return "Another account";
  }
}

const FALLBACK_TITLE: Record<SignRequest["kind"], string> = {
  transaction: "Confirm a transaction",
  "typed-data": "Sign data",
  message: "Sign a message",
  authorization: "Let this account run new code",
};

/** "2 signatures: Allow, then Shield" from the intent's plan; null without one. */
function planText(r: SignRequest): string | null {
  const steps = r.intent?.steps;
  if (!steps?.length) return null;
  const max = steps.reduce((n, s) => n + (s.repeat ?? 1), 0);
  const min = steps.filter((s) => !s.optional).length;
  const count = min === max ? plural(max, "signature") : `Up to ${plural(max, "signature")}`;
  const names = steps.map((s) => `${s.label}${s.optional ? " (if needed)" : ""}${(s.repeat ?? 1) > 1 ? ` (up to ${s.repeat})` : ""}`);
  return `${count}: ${names.join(", then ")}`;
}

/** What becomes public and what stays private: the screen's words, else what the request itself shows. */
function privacy(r: SignRequest): { pub: string[]; priv: string[] } {
  // A platform used from the main account: the screen's words were written for a sub-wallet, so say it plainly.
  if (isPublicMain(r))
    return {
      pub: [
        "What this step does, at your main address: anyone reading the chain can tie it to you and to everything else that address does",
        ...(r.value ? ["The BNB sent with it"] : []),
        ...(r.kind === "transaction" ? ["The network fee"] : []),
      ],
      priv: [],
    };
  const who = { main: "your main account", "sub-wallet": "this account", receive: "this one-time address", other: "this account" }[r.account.kind];
  const hidden = r.args?.some((a) => a.value.startsWith("hidden") || /hidden amounts$/.test(a.value)) ?? false;
  const pub =
    r.intent?.public ??
    (r.kind === "transaction"
      ? [
          `That ${who} sent a transaction to ${r.contract?.name ?? "this contract"}, and when`,
          ...(r.value ? ["The BNB sent with it"] : []),
          "The network fee",
        ]
      : r.kind === "authorization"
        ? ["Once it is used on-chain, anyone can see which code this address runs"]
        : ["Nothing goes on-chain from signing alone. Whoever gets the signature can use it as the data allows"]);
  const priv = r.intent?.private ?? (hidden ? ["The values shown as hidden under Details stay encrypted"] : []);
  return { pub, priv };
}

/**
 * An account's fee row (SignRequest.networkFee): the core's words (utils/src/sponsor.ts feeText), e.g. "About 0.03 USDC
 * from Trading (estimate) · at most 0.06 USDC" until the sponsor's quote replaces it, and who sends it.
 */
export const networkFeeText = (fee: NetworkFee): { value: string; payer: string } => ({ value: fee.text, payer: fee.detail });

function feeText(r: SignRequest, fee?: NetworkFee): { value: string; payer?: string } {
  // An account's transaction: who pays (its USDC or WBNB through SNAP!'s sponsor, the gas account, or its own BNB).
  if (fee) return networkFeeText(fee);
  // Automatic gas (SnapConfig.autoGas): the gas station tops the signer up first, paid from the gas account.
  const gas = r.gasAccount;
  if (gas) {
    // The plan put a gas top-up first (utils gas.ts withMainGas): the gas account is filled from the private balance
    // before it pays, with an advance of BNB for the top-up itself when the main account has none.
    const topUpFirst = r.intent?.steps?.some((s) => s.label.startsWith("Top up your gas account with"));
    const advanced = r.intent?.steps?.some((s) => s.kind === "typed-data" && s.functionName === "GasAdvance");
    const payer = topUpFirst
      ? `Paid from your gas account, topped up first from your private balance${advanced ? " (the SNAP! gas station advances the BNB for that top-up)" : ""}`
      : `Paid from your gas account: the SNAP! gas station sends up to ${bnb(gas.wei)} BNB to your main account first; what's left stays there`;
    // The gas account is charged in dollars: the BNB it sends (up to a few times the fee), the station's transfer and
    // its fee. The core passes that charge (MainGasPlan.costUsd) when it has it; else the fee alone, in BNB.
    const cost = gas.costUsd;
    if (cost !== undefined) return { value: `About ${usdText(cost)} from your gas account`, payer };
    return { value: r.fee !== undefined ? `About ${bnb(r.fee)} BNB` : `Up to ${bnb(gas.wei)} BNB`, payer };
  }
  const payer = isPublicMain(r) ? mainFeePayer() : r.intent?.feePayer;
  if (r.fee !== undefined) return { value: `About ${bnb(r.fee)} BNB`, payer: payer ?? `Paid by: ${accountName(r.account, r)}` };
  if (r.kind === "transaction") return { value: "A small amount of BNB, set when it's sent", payer: payer ?? `Paid by: ${accountName(r.account, r)}` };
  return { value: payer ?? "None from you: signing alone costs nothing" };
}

/** A call's name in a batch: the intent step that names its function, else plain words for the function. */
function callLabel(r: SignRequest, c: NonNullable<SignRequest["calls"]>[number]): string {
  const at = c.contract.address.toLowerCase();
  const steps = r.intent?.steps?.filter((s) => s.functionName && s.functionName === c.functionName) ?? [];
  const step = steps.find((s) => s.contract?.toLowerCase() === at) ?? steps.find((s) => !s.contract);
  if (step) return step.label;
  switch (c.functionName) {
    case "approve":
      return `Allow ${c.contract.name ?? "a token"}`;
    case "setOperator":
      return "Allow the relay";
    case "wrap":
      return "Make it private";
    case "deposit":
      return c.contract.name && /relay/i.test(c.contract.name) ? "Into the relay" : "Wrap BNB";
    case "withdraw":
      return "Unwrap";
    case undefined:
      return c.contract.name ?? "Call";
    default:
      return c.functionName;
  }
}

/** The core turns on the account code (EIP-7702) with this batch: its note says so. */
const turnsOnCode = (r: SignRequest) => !!r.notes?.some((n) => /EIP-7702|account code/i.test(n));

/** "One transaction: Allow USDC, then Swap" for a batch (SignRequest.calls); null otherwise. */
function batchText(r: SignRequest, fee?: NetworkFee): string | null {
  if (!r.calls?.length) return null;
  const names: string[] = [];
  for (const c of r.calls) {
    const n = callLabel(r, c);
    if (names[names.length - 1] !== n) names.push(n);
  }
  const count = fee && fee.transactions > 1 ? `${fee.transactions} transactions` : "One transaction";
  return `${count}: ${names.join(", then ")}${turnsOnCode(r) ? " (and turns on account code the first time)" : ""}`;
}


// ------------------------------------------------------------------ the receipt's parts

const FULL_ADDRESS = /0x[0-9a-fA-F]{40}/;
const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** A row's value: any full address in it is printed whole in mono under the words (or its short form), so it can be checked. */
function printed(value: string): ReactNode {
  const m = value.match(FULL_ADDRESS);
  if (!m) return value;
  const words = value.replace(m[0], "").replace(/\s*·\s*$/, "").replace(/^\s*·\s*/, "").trim();
  return (
    <>
      {words || shortAddr(m[0])}
      <span className="mono">{m[0]}</span>
    </>
  );
}

/** "25 DEC 2026 · 21:50", the receipt's time line. */
function stampTime(d: Date) {
  const day = d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `${day} · ${time}`;
}

/** What the receipt is for, in a word: the first word of the screen's title ("Send", "Pay"), else the kind. */
function receiptWord(r: SignRequest) {
  const first = r.intent?.title.split(" ")[0];
  if (first) return first;
  return { transaction: "Transaction", "typed-data": "Signature", message: "Message", authorization: "Authorization" }[r.kind];
}

/** The rubber stamp for the signatures row: "1 SIG / READY", "2 SIGS / READY", "UP TO / 3 SIGS" (two short lines fit the ring), "1 TX / READY". */
function stampText(signatures: string) {
  const tx = signatures.match(/^(One|\d+) transactions?/);
  if (tx) return `${tx[1] === "One" ? 1 : tx[1]} TX\nREADY`;
  const upTo = signatures.match(/^Up to (\d+)/);
  if (upTo) return `UP TO\n${upTo[1]} SIGS`;
  const n = signatures.match(/^(\d+) signature/);
  if (n) return `${n[1]} SIG${n[1] === "1" ? "" : "S"}\nREADY`;
  return "CHECK\nSTEP";
}

/** A token's coin for the big amount ("25 USDC" → USDC), when the amount names one. */
function amountCoin(value: string) {
  const symbol = value.trim().split(/\s+/).pop()?.toUpperCase();
  const t = symbol ? tokens.find((x) => x.symbol === symbol) : undefined;
  return t ? <TokenIcon symbol={t.symbol} size={32} color={t.color} raised /> : undefined;
}

/**
 * The route strip's ends: who sends ("You" for the main account) and where it goes (the end of the recipient's address,
 * else the contract). Only transactions travel anywhere.
 */
function routeOf(r: SignRequest): { from: string; to: string; nym: boolean } | null {
  if (r.kind !== "transaction") return null;
  const toRow = r.intent?.rows?.find((row) => row.label === "To" || row.label === "Paid to");
  const toAddress = toRow?.value.match(FULL_ADDRESS)?.[0];
  // An address in the To row is where it goes; otherwise the transaction goes to a contract (a balance named in the
  // row, "Your private balance", is reached through that contract).
  // A move into your own private balance (Shield) ends there, not at the token's contract.
  const to = toAddress
    ? `…${toAddress.slice(-6)}`
    : toRow && /private balance/i.test(toRow.value)
      ? "Private"
      : (r.contract?.name ?? (r.contract ? `…${r.contract.address.slice(-6)}` : (toRow?.value ?? "BNB Chain")));
  const from = r.account.kind === "main" ? "You" : accountName(r.account, r);
  return { from, to, nym: signerVia(r.account.kind) === "nym" };
}

/** The strip when this account's transactions go direct in the current network mode: a plain line that says so. */
function DirectRoute({ from, to }: { from: string; to: string }) {
  return (
    <div className="orRoute cfDirect" role="img" aria-label={`From ${from === "You" ? "you" : from} straight to ${to}, not through the Nym mixnet`}>
      <b>{from}</b>
      <u />
      <small aria-hidden>direct</small>
      <u />
      <b>{to}</b>
    </div>
  );
}

// ------------------------------------------------------------------ the sheet

function Sheet({ pending, waiting }: { pending: Pending; waiting: number }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const r = pending.request;
  const intent = r.intent;
  const cancel = () => answer(pending.id, false);

  // Confirm works only after a moment: the sheet opens where the screen's own button was (Send and Pay sit at the
  // bottom, like Confirm), so a double tap on that button must not confirm unseen. With motion, the receipt prints
  // first and Confirm arms once the paper is out; under reduced motion the receipt is there at once and the safety
  // wait stays.
  const reduced = useReducedMotion();
  const armMs = reduced ? ARM_MS : PRINT_ARM_MS;
  const armed = useArmed(armMs, pending.id);
  const [printing, setPrinting] = useState(!reduced);
  const [printedAt] = useState(() => new Date());
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    // Focus goes to the title, not to Confirm: an Enter meant for the screen behind must not confirm.
    titleRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!printing) return;
    const t = setTimeout(() => setPrinting(false), PRINT_MS);
    return () => clearTimeout(t);
  }, [printing]);

  // The fee estimate shows at once; the sponsor's quote replaces it while the sheet is open (never rejects).
  const [networkFee, setNetworkFee] = useState<NetworkFee | undefined>(r.networkFee);
  const [quoting, setQuoting] = useState(!!r.networkFee?.estimate && !!r.networkFeeLater);
  useEffect(() => {
    if (!r.networkFeeLater) return;
    let live = true;
    void r.networkFeeLater.then(
      (f) => {
        if (!live) return;
        if (f) setNetworkFee(f);
        setQuoting(false);
      },
      () => live && setQuoting(false),
    );
    return () => {
      live = false;
    };
  }, [r.networkFeeLater]);

  const batch = batchText(r, networkFee);
  const plan = batch ?? (r.planned ? planText(r) : null);
  const { pub, priv } = privacy(r);
  const fee = feeText(r, networkFee);
  const unplanned = !!intent && !r.planned;
  const signatures = plan ?? (unplanned ? `This one (step ${r.step})` : "1 signature");
  const titleId = `cf-title-${pending.id}`;
  // The gas top-up's own sheet has its own layout (GasTopUpSheet.tsx): the same words, the amount first.
  const topUp = gasTopUpOf(r);

  // The receipt: the amount printed large (it leaves the rows), the route a transaction takes, then the rows.
  const amountRow = intent?.rows?.find((row) => row.label === "Amount");
  const rows = (intent?.rows ?? []).filter((row) => row !== amountRow);
  const amountSub = pub.some((t) => /^the amount/i.test(t))
    ? "The amount is public on-chain"
    : priv.some((t) => /amount/i.test(t))
      ? "The amount is encrypted on-chain"
      : undefined;
  const total = intent?.steps?.reduce((n, st) => n + (st.repeat ?? 1), 0) ?? 1;
  const route = routeOf(r);

  return (
    <dialog
      ref={ref}
      className={topUp ? "cfSheet cfGas" : "cfSheet"}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        cancel();
      }}
      onClick={(e) => {
        if (e.target === ref.current) cancel();
      }}
    >
      <span className="sheetGrab" aria-hidden />
      <article>
        {topUp ? (
          <GasTopUpHead topUp={topUp} titleId={titleId} titleRef={titleRef} waiting={waiting} />
        ) : (
          <div className="dialogTitle cfHead">
            <h2 id={titleId} ref={titleRef} tabIndex={-1}>
              {intent?.title ?? FALLBACK_TITLE[r.kind]}
            </h2>
            {waiting > 0 && <span className="cfCount">{`${waiting} more waiting`}</span>}
          </div>
        )}

        {unplanned && (
          <p className="cfWarn" role="alert">
            <TriangleAlert size={16} aria-hidden />
            <span>This step wasn&apos;t in what you confirmed for this action, so SNAP! asks again. Check it before you confirm.</span>
          </p>
        )}

        {topUp ? (
          <GasTopUpBody
            topUp={topUp}
            signer={{ name: accountName(r.account, r), address: r.account.address }}
            fee={fee}
            quoting={quoting}
            signatures={signatures}
            pub={pub}
            priv={priv}
          />
        ) : (
          <Receipt
            printing={printing && !reduced}
            label={armed || reduced ? "Check, then confirm" : "Printing…"}
            count={`${r.step} of ${Math.max(r.step, total)}`}
            head={[`SNAP! · ${receiptWord(r)}`, stampTime(printedAt)]}
            route={route?.nym ? { from: route.from, to: route.to } : false}
          >
            {route && !route.nym && <DirectRoute from={route.from} to={route.to} />}
            {amountRow && (
              <ReceiptAmount icon={amountCoin(amountRow.value)} sub={amountSub}>
                {amountRow.value}
              </ReceiptAmount>
            )}
            {(amountRow || route) && <ReceiptCut />}
            <dl className="orRows cfRows">
              {rows.map((row) => (
                <ReceiptRow key={row.label} label={row.label}>
                  {printed(row.value)}
                </ReceiptRow>
              ))}
              <ReceiptRow label="Signs with">
                {accountName(r.account, r)}
                <span className="mono">{r.account.address}</span>
              </ReceiptRow>
              <div className="orRow">
                <dt>Network fee</dt>
                <dd className="cfFee" aria-busy={quoting}>
                  <span>
                    {fee.value}
                    {quoting && <LoaderCircle size={13} className="cfSpin" aria-label="Getting the exact fee" />}
                  </span>
                  {fee.payer && <small>{fee.payer}</small>}
                </dd>
              </div>
              <ReceiptRow label="Signatures" stamp={stampText(signatures)}>
                {signatures}
              </ReceiptRow>
            </dl>
            <ReceiptCut />
            <div className="orPriv cfPrivacy">
              <section className="pub">
                <h3>
                  <Eye aria-hidden /> What&apos;s public
                </h3>
                <ul>
                  {pub.map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ul>
              </section>
              <section className="prv">
                <h3>
                  <EyeOff aria-hidden /> What stays private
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
          </Receipt>
        )}

        {!!r.later?.length && (
          <div className="cfLater">
            <h3>Then, on its own</h3>
            <ul>
              {r.later.map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          </div>
        )}
        {r.notes?.map((t) => (
          <p className="cfNote" key={t}>
            <Info size={15} aria-hidden />
            <span>{t}</span>
          </p>
        ))}

        <details className="cfDetails">
          <summary>
            Details <ChevronDown size={16} aria-hidden />
          </summary>
          <dl>
            <div>
              <dt>Kind</dt>
              <dd>{r.kind === "typed-data" ? "Typed data (EIP-712)" : r.kind === "authorization" ? "EIP-7702 authorization" : r.kind === "message" ? "Message (personal_sign)" : "Transaction"}</dd>
            </div>
            {r.calls && r.calls.length > 1 && (
              <div>
                <dt>Calls</dt>
                <dd>
                  <ol className="cfCalls">
                    {r.calls.map((c, i) => (
                      <li key={i}>
                        <span>
                          {c.contract.name ?? "Unknown contract"} · <span className="cfMono">{c.functionName ?? "raw call"}</span>
                        </span>
                        <small className="cfMono">{c.contract.address}</small>
                        {c.args?.map((a, j) => (
                          <small key={`${a.name}-${j}`} className="cfMono">
                            {a.name}: {a.value}
                          </small>
                        ))}
                        {c.value !== undefined && c.value > 0n && <small>BNB sent: {bnb(c.value)} BNB</small>}
                        {!c.functionName && c.data && <small className="cfMono">{c.data}</small>}
                      </li>
                    ))}
                  </ol>
                </dd>
              </div>
            )}
            {r.contract && (
              <div>
                <dt>{r.kind === "typed-data" ? "Verifying contract" : r.kind === "authorization" ? "Code" : "Contract"}</dt>
                <dd>
                  {r.contract.name ?? "Unknown contract"}
                  <small className="cfMono">{r.contract.address}</small>
                </dd>
              </div>
            )}
            {r.functionName && (
              <div>
                <dt>{r.kind === "typed-data" ? "Type" : "Function"}</dt>
                <dd className="cfMono">{r.functionName}</dd>
              </div>
            )}
            {r.args?.map((a, i) => (
              <div key={`${a.name}-${i}`}>
                <dt className="cfMono">{a.name}</dt>
                <dd className="cfMono">{a.value}</dd>
              </div>
            ))}
            {r.value !== undefined && r.value > 0n && (
              <div>
                <dt>BNB sent</dt>
                <dd>{bnb(r.value)} BNB</dd>
              </div>
            )}
            {r.message !== undefined && (
              <div>
                <dt>Message</dt>
                <dd className="cfMono cfPre">{r.message}</dd>
              </div>
            )}
            {r.data && (
              <div>
                <dt>Data</dt>
                <dd className="cfMono">{r.data}</dd>
              </div>
            )}
            <div>
              <dt>Signer</dt>
              <dd className="cfMono">{r.account.address}</dd>
            </div>
            <div>
              <dt>Step</dt>
              <dd>{r.step}</dd>
            </div>
          </dl>
        </details>

        <div className="cfButtons">
          <button type="button" className="key lg cfCancel" onClick={cancel}>
            Cancel
          </button>
          {/* aria-disabled, not disabled: it keeps its place in the tab order and says why it waits (the sweep). */}
          <button
            type="button"
            className="key lg primary armKey cfConfirm"
            data-arming={armed ? undefined : ""}
            aria-disabled={!armed}
            style={cssVars({ "--arm-ms": `${armMs}ms` })}
            onClick={() => armed && answer(pending.id, true)}
          >
            Confirm
          </button>
        </div>
      </article>
    </dialog>
  );
}

/** Mount once inside the unlocked wallet. Shows the core's requests one at a time. */
export default function ConfirmSheet() {
  const pending = useSyncExternalStore(subscribe, () => queue, () => EMPTY);
  useEffect(() => {
    mounted++;
    return () => {
      mounted--;
      // The wallet closed (locked): whatever was waiting is answered no, so nothing is signed unseen.
      if (mounted === 0) for (const p of [...queue]) answer(p.id, false);
    };
  }, []);
  const current = pending[0];
  if (!current) return null;
  return <Sheet key={current.id} pending={current} waiting={pending.length - 1} />;
}

/** Whether an error is the user cancelling a confirmation sheet (show "Cancelled. Nothing was sent." calmly). */
export const isCancel = (e: unknown) => e instanceof Error && e.name === "UserRejectedError";
