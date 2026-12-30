"use client";
// TEMPLATE: a complete screen in direction C ("Toy objects"). Copy it to start a new screen (README.md says how).
// The rules behind every choice here are in docs/UI-GUIDELINES.md; tokens and component props are in
// wallet-ui/DESIGN.md. Section names in the comments below ("Anatomy", "Privacy"…) point into the guidelines.
//
// Nothing in the app imports this file, so it is never bundled. wallet-ui/templates/tsconfig.json typechecks it, and
// apps/web's `typecheck` script (so the root `npm run typecheck`) runs that config: it fails here when a shared
// component's API changes. It is kept out of apps/web/tsconfig.json, so `next build` never checks the template.
//
// What it is: "Private balance", a made-up screen that shows the private balance in a vault, the tokens it holds, and
// a form to move an amount between private and public. The data is sample data from readTokens() below; replace it
// with your real read. Everything else (layout, states, privacy, motion, copy) is what a real screen should do.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowDownLeft, ArrowUpRight, Eye, EyeOff, Inbox, Lock } from "lucide-react";
import { formatAmount, parseAmount } from "@snap/utils/mock";

import { usd } from "../data";
import { errorText } from "../errors";
import { TokenIcon } from "../Icons";
import { Key, Segmented, ToyKey } from "../Keys";
import LoadingNote from "../LoadingNote";
import { Vault, useReducedMotion } from "../Objects";
import { mask, maskAmounts, useHideBalances } from "../privacy";
import { AmountInput, Chip, InfoRow, Meter, Plate, toast } from "../Surfaces";
import TemplateSheet, { type TplReview } from "./TemplateSheet";
// The template keeps its CSS next to it and imports it here, so template.css never reaches wallet.css (and the
// bundle). A real screen @imports its file from wallet.css with the others (README.md, step 3).
import "./template.css";

// ------------------------------------------------------------------ data (replace with your real read)

type Kind = "private" | "public";

interface TplToken {
  symbol: string;
  name: string;
  /** Private: encrypted, only you can read the amount. Public: at your main address, anyone can see it. */
  kind: Kind;
  /** Base units, as the core returns them (bigint). Show with formatAmount, read input with parseAmount; never do
   *  Number maths on the amount itself. Only a dollar estimate for display may convert to Number (see `worth`). */
  amount: bigint;
  decimals: number;
  /** Dollars per token, for the value column. */
  price: number;
}

const SAMPLE: TplToken[] = [
  { symbol: "USDC", name: "USD Coin", kind: "private", amount: 2_450_250_000n, decimals: 6, price: 1 },
  { symbol: "BNB", name: "BNB", kind: "private", amount: 3_100_000n, decimals: 6, price: 620.4 },
  { symbol: "NVDA", name: "NVIDIA", kind: "private", amount: 1_500_000n, decimals: 6, price: 141.25 },
  { symbol: "USDC", name: "USD Coin", kind: "public", amount: 250_280_000n, decimals: 6, price: 1 },
];

/** Which sample to show: "ready" (tokens), "empty" (none yet) or "error" (the first read fails, Try again works). */
export type TplSample = "ready" | "empty" | "error";

/** A stand-in for the real read (snap.balances…): resolves after a moment, like a read through the mixnet would. */
function readTokens(sample: TplSample, attempt: number): Promise<TplToken[]> {
  return new Promise((resolve, reject) =>
    setTimeout(() => {
      if (sample === "error" && attempt === 0) reject(new Error("Couldn't read your balances. Nothing changed."));
      else resolve(sample === "empty" ? [] : SAMPLE);
    }, 700),
  );
}

// A dollar estimate for display only, so converting to Number is fine here (SendPage's worth does the same). The
// token amount itself stays bigint.
const worth = (t: TplToken) => (Number(t.amount) / 10 ** t.decimals) * t.price;
const sum = (list: TplToken[], kind: Kind) => list.filter((t) => t.kind === kind).reduce((n, t) => n + worth(t), 0);

/** The tokens after moving `amount` of `symbol` out of `from` into the other kind. */
function moved(list: TplToken[], symbol: string, amount: bigint, from: Kind): TplToken[] {
  const to: Kind = from === "private" ? "public" : "private";
  const source = list.find((t) => t.symbol === symbol && t.kind === from);
  if (!source) return list;
  const next = list.map((t) => (t === source ? { ...t, amount: t.amount - amount } : t));
  const target = next.find((t) => t.symbol === symbol && t.kind === to);
  return (target ? next.map((t) => (t === target ? { ...t, amount: t.amount + amount } : t)) : [...next, { ...source, kind: to, amount }]).filter(
    (t) => t.amount > 0n,
  );
}

// ------------------------------------------------------------------ layout helpers

/**
 * True on a phone and in the extension's side panel (360–420 px). The same query as AccountsPage.tsx's useNarrow. CSS
 * handles the layout through `.dk.narrow`; JS only needs this for sizes CSS can't set, like an object's `size`.
 */
const compactQuery = "(max-width: 520px)";
function useCompact() {
  return useSyncExternalStore(
    (update) => {
      const m = window.matchMedia(compactQuery);
      m.addEventListener("change", update);
      return () => m.removeEventListener("change", update);
    },
    () => window.matchMedia(compactQuery).matches,
    () => false,
  );
}

type Load = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; tokens: TplToken[] };
type Filter = "all" | Kind;
type Direction = "shield" | "unshield";

// ------------------------------------------------------------------ the screen

export default function TemplateScreen({
  sample = "ready",
  open,
}: {
  /** Template only: which sample data to show. Delete with readTokens when you wire the real read. */
  sample?: TplSample;
  /** Opens another page (Desktop.tsx passes its `open`). Optional so the template renders on its own. */
  open?: (page: "Send" | "Receive") => void;
}) {
  // Privacy: one switch for the whole wallet (privacy.ts). Every amount and dollar value below goes through mask() or
  // maskAmounts(); objects and Meter read the same switch themselves.
  const { hidden, toggle } = useHideBalances();
  // Motion: objects and keys already follow prefers-reduced-motion in CSS. JS only needs the hook for effects it
  // times or scrolls itself (here: the smooth scroll after confirming).
  const reduced = useReducedMotion();
  const compact = useCompact();

  // ---- the read: loading → ready | error, with Try again
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  useEffect(() => {
    let live = true;
    readTokens(sample, attempt).then(
      (tokens) => live && setLoad({ state: "ready", tokens }),
      // errorText: one plain line from any error (viem's included), never a stack or calldata.
      (e) => live && setLoad({ state: "error", message: errorText(e, "Couldn't read your balances. Try again.") }),
    );
    return () => {
      live = false;
    };
  }, [sample, attempt]);
  const retry = () => {
    setLoad({ state: "loading" });
    setAttempt((n) => n + 1);
  };
  const tokens = load.state === "ready" ? load.tokens : [];
  // "…" while reading, "–" when the read failed: never a made-up $0.00 (Privacy).
  const unread = load.state === "error" ? "–" : "…";
  const privateUsd = sum(tokens, "private");
  const publicUsd = sum(tokens, "public");

  // ---- the list's filter: a Segmented control (options of one view), not tabs
  const [filter, setFilter] = useState<Filter>("all");
  const shown = filter === "all" ? tokens : tokens.filter((t) => t.kind === filter);

  // ---- the form
  const [direction, setDirection] = useState<Direction>("unshield");
  const [symbol, setSymbol] = useState("USDC");
  const [amount, setAmount] = useState("");
  const from: Kind = direction === "shield" ? "public" : "private";
  const source = tokens.find((t) => t.symbol === symbol && t.kind === from);
  const symbols = [...new Set(tokens.filter((t) => t.kind === from).map((t) => t.symbol))];
  let parsed: bigint | null = null;
  let amountError = "";
  if (amount.trim()) {
    try {
      parsed = parseAmount(amount, source?.decimals ?? 6);
    } catch (e) {
      amountError = errorText(e);
    }
  }
  const tooMuch = parsed !== null && parsed > (source?.amount ?? 0n);
  const [preparing, setPreparing] = useState(false);
  const [running, setRunning] = useState(false);
  const [review, setReview] = useState<TplReview | null>(null);
  const [done, setDone] = useState("");
  const ready = load.state === "ready" && parsed !== null && parsed > 0n && !tooMuch && !preparing && !running;
  // The primary key's label says why it can't be pressed, the way Send and Swap do.
  const label = running
    ? direction === "shield"
      ? "Shielding…"
      : "Unshielding…"
    : amountError
      ? amountError
      : tooMuch
        ? `Not enough ${from} ${symbol}`
        : direction === "shield"
          ? "Review shield"
          : "Review unshield";

  // Timers the screen starts are cleared when it goes away.
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const later = (ms: number, fn: () => void) => timers.current.push(setTimeout(fn, ms));

  const startReview = () => {
    if (!ready || parsed === null) return;
    const text = `${formatAmount(parsed, source?.decimals ?? 6)} ${symbol}`;
    // Loading on the key while the screen prepares the review (in a real screen: building the plan, a quote).
    setPreparing(true);
    later(500, () => {
      setPreparing(false);
      setReview({
        id: `${Date.now()}`,
        title: `${direction === "shield" ? "Shield" : "Unshield"} ${text}`,
        word: direction === "shield" ? "SHIELD" : "UNSHIELD",
        amount: text,
        icon: <TokenIcon symbol={symbol} size={30} />,
        amountNote: direction === "shield" ? "The amount is public on-chain" : "The amount becomes public on-chain",
        rows: [
          { label: "From", value: direction === "shield" ? "Your public balance" : "Your private balance" },
          { label: "To", value: direction === "shield" ? "Your private balance" : "Your public balance" },
          // Fees: say what it costs and who pays, in words (ConfirmSheet's feeText). Never a raw gas number.
          { label: "Network fee", value: "About $0.02 from your gas account" },
        ],
        pub: direction === "shield" ? [`That your main address shielded ${text}.`] : [`That your main address received ${text}.`],
        priv: direction === "shield" ? ["What you do with it next."] : ["Your private balance before and after."],
      });
    });
  };

  const confirm = () => {
    const r = review;
    if (!r || parsed === null) return;
    const amountNow = parsed;
    setReview(null);
    setRunning(true);
    later(1600, () => {
      setRunning(false);
      setAmount("");
      setLoad((l) => (l.state === "ready" ? { state: "ready", tokens: moved(l.tokens, symbol, amountNow, from) } : l));
      // A sentence with amounts in it goes through maskAmounts, so it reads "Unshielded ***** USDC" while hidden.
      const line = `${direction === "shield" ? "Shielded" : "Unshielded"} ${r.amount}`;
      setDone(line);
      toast(maskAmounts(hidden, line), { sub: "Your balances are updated" });
      document.getElementById("tpl-tokens")?.scrollIntoView({ block: "start", behavior: reduced ? "auto" : "smooth" });
    });
  };

  // ---------------------------------------------------------------- render
  return (
    // .dkPage: the shared page column (gap, max width) every page uses. .tplPage holds this screen's own rules.
    <div className="dkPage tplPage">
      {/* Anatomy, title row: the page's one <h1> (.dkTitle) and its tools on the right. Icon-only keys get an
          aria-label; a toggle key says its state with aria-pressed. */}
      <div className="tplHead">
        <h1 className="dkTitle">Private balance</h1>
        <div className="tplTools">
          <Chip kind="private" size="lg" />
          <Key icon aria-label={hidden ? "Show balances" : "Hide balances"} aria-pressed={hidden} onClick={toggle}>
            {hidden ? <EyeOff size={18} /> : <Eye size={18} />}
          </Key>
        </div>
      </div>

      {/* Anatomy, hero zone: one plate with the screen's ONE object (3D objects: Vault = the private balance), the
          number as plain text beside it, a meter accent and up to four toy keys. */}
      {/* Phone: this sample's hero fills about half the first screen, because the balance IS this screen's main
          task. A real screen whose main task is a form or a list keeps that above the fold (3D objects, rule 7):
          use a smaller `size` on the object, or no hero. */}
      <Plate className="tplHero" aria-label="Private balance">
        <div className="tplHeroObj">
          {/* Decorative (Vault is aria-hidden itself). It reads the wallet-wide hide-balances switch by itself and
              masks its own LCD, so don't pass `hidden` (only to override it, e.g. a preview). Scale with `size`,
              never with CSS on its parts. */}
          <Vault amount={load.state === "ready" ? usd(privateUsd) : unread} size={compact ? 0.56 : 0.9} tilt={!compact} />
        </div>
        <div className="tplHeroText">
          <span className="tplLabel">Private balance</span>
          {/* The real number, as text, masked while hidden. */}
          <strong className="tplTotal">{load.state === "ready" ? mask(hidden, usd(privateUsd)) : unread}</strong>
          <p className="tplSub">Encrypted with Zama. Only you can read it.</p>
          {load.state === "ready" && (hidden || privateUsd + publicUsd > 0) && (
            // Meter: decorative bar + a real legend. While hidden it draws equal slabs and masks the legend itself.
            // Left out when there is nothing to split (an empty bar says nothing); while hidden it always shows.
            <Meter
              size="sm"
              label="Balance by kind"
              parts={[
                { label: "Private", value: privateUsd, color: "mint", amount: usd(privateUsd) },
                { label: "Public", value: publicUsd, color: "butter", amount: usd(publicUsd) },
              ]}
            />
          )}
        </div>
        {/* Anatomy, action keys: ToyKeys are the hero's main actions, cap colour by meaning (berry sends, mint
            receives, lilac swaps, butter buys, sky accounts). Everywhere else use Key. */}
        <div className="tplActions">
          <ToyKey cap="berry" icon={<ArrowUpRight />} onClick={() => open?.("Send")}>
            Send
          </ToyKey>
          <ToyKey cap="mint" icon={<ArrowDownLeft />} onClick={() => open?.("Receive")}>
            Receive
          </ToyKey>
        </div>
      </Plate>

      <div className="tplColumns">
        {/* Anatomy, content plate: a Plate with a caps title and a tool on the right. Rows inside are flat (depth-0):
            they only tint on hover when they open something. No objects in lists. */}
        <Plate
          id="tpl-tokens"
          className="tplTokens"
          title="Your tokens"
          action={
            <Segmented<Filter>
              label="Show tokens"
              value={filter}
              onChange={setFilter}
              options={[
                { value: "all", label: "All" },
                { value: "private", label: "Private" },
                { value: "public", label: "Public" },
              ]}
            />
          }
        >
          {load.state === "loading" ? (
            // Loading: say what is being read. LoadingNote also tells the truth about a slow mixnet connection live.
            <LoadingNote step="custom" title="Reading your tokens…" compact />
          ) : load.state === "error" ? (
            // Error: what failed in plain words, that nothing changed, and one way out. role="alert" reads it out.
            <div className="tplError" role="alert">
              <span>{load.message}</span>
              <Key size="sm" onClick={retry}>
                Try again
              </Key>
            </div>
          ) : tokens.length === 0 ? (
            // Empty: what this place is for and the one next step, as a primary key. No object here (list screen).
            <div className="tplEmpty">
              <span className="tplEmptyIco" aria-hidden>
                <Inbox />
              </span>
              <h2>No tokens yet</h2>
              <p>Tokens you receive or shield show here.</p>
              <Key variant="primary" size="sm" onClick={() => open?.("Receive")}>
                Receive
              </Key>
            </div>
          ) : shown.length === 0 ? (
            <p className="tplNote">Nothing matches this filter</p>
          ) : (
            <ul className="tplList" aria-label="Your tokens">
              {shown.map((t) => (
                <li key={`${t.symbol}:${t.kind}`} className="tplRow">
                  {/* A private coin wears the mint lock (TokenIcon lock): an accent, fine in lists. */}
                  <TokenIcon symbol={t.symbol} size={40} lock={t.kind === "private"} raised />
                  <span className="tplRowText">
                    <strong>{t.name}</strong>
                    <small>{mask(hidden, `${formatAmount(t.amount, t.decimals)} ${t.symbol}`)}</small>
                  </span>
                  <span className="tplRowEnd">
                    <strong>{mask(hidden, usd(worth(t)))}</strong>
                    {/* Chip: what it is, in words and colour (mint Private, butter Public). Not pressable. */}
                    <Chip kind={t.kind} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Plate>

        {/* A form plate: Segmented for the direction, AmountInput for the number, InfoRow for what becomes public,
            then the keys (primary on the right/bottom, secondary beside it). */}
        <Plate className="tplForm" title="Move funds" aria-label="Move funds">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              startReview();
            }}
          >
            <Segmented<Direction>
              label="Direction"
              full
              value={direction}
              onChange={(d) => {
                setDirection(d);
                setDone("");
              }}
              options={[
                { value: "unshield", label: "Unshield" },
                { value: "shield", label: "Shield" },
              ]}
            />
            <AmountInput
              className="tplAmount"
              label="Amount"
              showLabel
              value={amount}
              onChange={(v) => {
                setAmount(v.replace(/[^\d.,]/g, ""));
                setDone("");
              }}
              invalid={!!amountError || tooMuch}
              disabled={load.state !== "ready" || running}
              token={
                // The token key. A real screen opens a picker here (SendPage's TokenList); the template cycles.
                <Key
                  className="tokenPick"
                  aria-label={`Token: ${symbol}. Change`}
                  disabled={symbols.length < 2 || running}
                  onClick={() => setSymbol(symbols[(symbols.indexOf(symbol) + 1) % symbols.length] ?? symbol)}
                >
                  <TokenIcon symbol={symbol} size={26} />
                  {symbol}
                </Key>
              }
              foot={
                <>
                  {/* Prices aren't secret (privacy.ts): the ≈ value of what is typed stays visible. */}
                  <span>{parsed !== null && source ? `≈ ${usd((Number(parsed) / 10 ** source.decimals) * source.price)}` : " "}</span>
                  <span className="tplBal">
                    {direction === "shield" ? "Public" : "Private"}{" "}
                    {/* "0" is masked too: a plain 0 would tell an onlooker which kind holds nothing (Privacy). */}
                    {load.state !== "ready" ? unread : mask(hidden, source ? formatAmount(source.amount, source.decimals) : "0")}
                    <Key
                      size="sm"
                      disabled={!source || running}
                      onClick={() => source && setAmount(formatAmount(source.amount, source.decimals).replace(/,/g, ""))}
                    >
                      Max
                    </Key>
                  </span>
                </>
              }
            />
            {(amountError || tooMuch) && (
              <p className="tplFieldError" role="alert">
                {amountError || `Not enough ${from} ${symbol}`}
              </p>
            )}
            {/* InfoRow: one sunk line about privacy or fees, its icon cap in the meaning colour. */}
            {direction === "unshield" ? (
              <InfoRow icon={<Eye />} tone="butter">
                <b>Unshield:</b> the amount becomes public at your main address.
              </InfoRow>
            ) : (
              <InfoRow icon={<Lock />} tone="mint">
                <b>Shield:</b> the amount is encrypted with Zama. Only you can read it.
              </InfoRow>
            )}
            {done && (
              // A status line for what just happened; masked like every sentence with amounts in it.
              <p className="tplNote" role="status">
                {maskAmounts(hidden, done)}.
              </p>
            )}
            <div className="tplKeys">
              {/* Secondary: disabled when there is nothing to clear (disabled keys go flat). */}
              <Key disabled={!amount || running} onClick={() => setAmount("")}>
                Clear
              </Key>
              {/* Primary: one per view. `loading` keeps its width and name, shows a spinner, sets aria-busy. */}
              <Key type="submit" variant="primary" size="lg" loading={preparing || running} disabled={!ready && !preparing && !running}>
                {label}
              </Key>
            </div>
          </form>
        </Plate>
      </div>

      {review && <TemplateSheet review={review} onConfirm={confirm} onCancel={() => setReview(null)} />}
    </div>
  );
}
