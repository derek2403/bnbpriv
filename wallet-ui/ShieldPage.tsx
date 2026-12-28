"use client";
// Shield and unshield, as a full page. Shield moves public tokens at the main address into the private balance;
// unshield moves private tokens back to public ones. The amount is public both ways. The core only does this for the
// main account. Live: shielding BNB wraps native tBNB into WBNB first; unshielding ends with the SNAP! backend
// releasing the public tokens a few minutes later (BNB comes back as WBNB, which the core counts in public BNB).
import { useEffect, useState, type ReactNode } from "react";
import { ArrowDown, ArrowLeft, ChevronDown, Eye, RotateCw, Search } from "lucide-react";
import { ASSETS, formatAmount, parseAmount, type AssetSymbol, type Balance, type Progress, type SignIntent } from "@snap/utils/mock";

import { goBack, pushBack } from "./backStack";
import { tokens, usd } from "./data";
import { TokenIcon } from "./Icons";
import { mask, useHideBalances } from "./privacy";
import { cachedBalances, coreMode, getSnap, type AccountSource } from "./snap";
import { isCancel } from "./ConfirmSheet";
import TxLink from "./TxLink";
import { DoneTicket } from "./SendMotion";
import { ASSET_SYMBOLS } from "./stocks";
import { errorText } from "./errors";
import { autoGasEnabled, isNoMainGas, mainBnbReserve, mainFeePayer, usdcMaxKeep } from "./gas";
import { MainGasActions, mainGasHelp } from "./GasActions";
import { Chip, InfoRow, Well } from "./Surfaces";

type Mode = "shield" | "unshield";
/** Every asset the core knows (stocks included), from its asset list. */
const SYMBOLS: AssetSymbol[] = ASSET_SYMBOLS;
/** Below this, a shield or unshield may not be able to pay its network fee from the main account's own BNB. */
const LOW_GAS = parseAmount("0.002", ASSETS.BNB.decimals);
/** cachedBalances only looks at the kind: the main account's last loaded private balances. */
const MAIN: AccountSource = { kind: "main", address: "0x" };

const fmt = (symbol: AssetSymbol, amount: bigint) => formatAmount(amount, ASSETS[symbol]?.decimals ?? 6);
const plain = (symbol: AssetSymbol, amount: bigint) => fmt(symbol, amount).replace(/,/g, "");
const nameOf = (symbol: AssetSymbol) => tokens.find((t) => t.symbol === symbol)?.name ?? symbol;
const colorOf = (symbol: AssetSymbol) => tokens.find((t) => t.symbol === symbol)?.color;
const amountIn = (list: Balance[] | null, symbol: AssetSymbol) => list?.find((b) => b.asset === symbol)?.amount ?? 0n;

const STEP_TEXT: Record<Progress["step"], string> = {
  encrypting: "Hiding the amount…",
  signing: "Signing…",
  sending: "Sending…",
  confirming: "Confirming…",
  decrypting: "Reading your balance…",
  "waiting-batch": "Waiting…",
  "waiting-relay": "Waiting…",
  unwrapping: "Releasing public tokens…",
};

type Side = Balance[] | null | "error";

/** What a shield or unshield does, for the confirmation sheet. */
function shieldIntent(mode: Mode, symbol: AssetSymbol, amount: string): SignIntent {
  const what = `${amount} ${symbol}`;
  // The same words as every other sheet (the fee line above it reads "About … BNB").
  const fee = mainFeePayer();
  if (mode === "shield")
    return {
      title: `Shield ${what}`,
      rows: [
        { label: "Amount", value: what },
        { label: "From", value: "Public balance at your main address" },
        { label: "To", value: "Your private balance" },
      ],
      public: ["The amount you shield", "Your main address", "That it moved into your private balance, and when"],
      private: ["What you do with it afterwards: later amounts stay hidden"],
      feePayer: fee,
      steps: [
        // BNB is wrapped into WBNB first (if the WBNB at your address isn't enough), and any token needs an allowance once.
        ...(symbol === "BNB" ? [{ label: "Wrap BNB", functionName: "deposit", optional: true }] : []),
        { label: "Allow", functionName: "approve", optional: true },
        { label: "Shield", functionName: "wrap" },
      ],
    };
  return {
    title: `Unshield ${what}`,
    rows: [
      { label: "Amount", value: what },
      { label: "From", value: "Your private balance" },
      { label: "To", value: `Public ${symbol === "BNB" ? "WBNB" : symbol} at your main address` },
    ],
    public: ["The amount, once the SNAP! server finishes the release", "Your main address, which receives the public tokens"],
    private: ["What stays in your private balance"],
    feePayer: fee,
    steps: [{ label: "Unshield", functionName: "unwrap" }],
  };
}

/**
 * The main account's public and private balances, each read once (in parallel). The private side starts from what
 * Home last loaded, since decrypting takes a while live. `retry` reads again only the sides that failed.
 */
function useBalances() {
  const [pub, setPub] = useState<Side>(null);
  const [priv, setPriv] = useState<Side>(() => cachedBalances(MAIN) ?? null);
  const [pubTry, setPubTry] = useState(0);
  const [privTry, setPrivTry] = useState(0);
  useEffect(() => {
    let live = true;
    void getSnap()
      .then((snap) => snap.balances.public())
      .then(
        (b) => live && setPub(b),
        () => live && setPub("error"),
      );
    return () => {
      live = false;
    };
  }, [pubTry]);
  useEffect(() => {
    let live = true;
    void getSnap()
      .then((snap) => snap.balances.private())
      .then(
        (b) => live && setPriv(b),
        // A failed fresh read keeps the cached balances, if there are any.
        () => live && setPriv((p) => (Array.isArray(p) ? p : "error")),
      );
    return () => {
      live = false;
    };
  }, [privTry]);
  /** Reads again only the sides that failed. */
  const retry = () => {
    if (pub === "error") {
      setPub(null);
      setPubTry((n) => n + 1);
    }
    if (priv === "error") {
      setPriv(null);
      setPrivTry((n) => n + 1);
    }
  };
  return { pub, priv, retry, failed: pub === "error" || priv === "error" };
}

function Head({ title, back, disabled, children }: { title: string; back: () => void; disabled?: boolean; children?: ReactNode }) {
  return (
    <header className="sndHead">
      <button type="button" className="key icon sm sndBack" aria-label="Back" onClick={back} disabled={disabled}>
        <ArrowLeft size={20} />
      </button>
      <div>
        <h1>{title}</h1>
        {children}
      </div>
    </header>
  );
}

function NetworkIcon({ symbol, size }: { symbol: AssetSymbol; size: number }) {
  return (
    <span className="sndIcon">
      <TokenIcon symbol={symbol} size={size} color={colorOf(symbol)} />
      <span className="sndNet" title="BNB Smart Chain testnet">
        <TokenIcon symbol="BNB" size={Math.round(size * 0.42)} />
      </span>
    </span>
  );
}

/** One side's amount for display: the amount, "Loading…", or a dash when it could not be read. */
function sideText(side: Side, symbol: AssetSymbol, hidden: boolean) {
  if (side === null) return "Loading…";
  if (side === "error") return "—";
  return mask(hidden, fmt(symbol, amountIn(side, symbol)));
}

function TokenList({ mode, pub, priv, choose, back }: { mode: Mode; pub: Side; priv: Side; choose: (s: AssetSymbol) => void; back: () => void }) {
  const { hidden } = useHideBalances();
  const [query, setQuery] = useState("");
  const words = query.trim().toLowerCase();
  // Tokens there is something of to move come first; the rest keep the core's order.
  const source = mode === "shield" ? pub : priv;
  const has = (s: AssetSymbol) => (Array.isArray(source) && amountIn(source, s) > 0n ? 1 : 0);
  const found = SYMBOLS.filter((s) => `${s} ${nameOf(s)}`.toLowerCase().includes(words)).sort((a, b) => has(b) - has(a));
  return (
    <div className="sndBody">
      <Head title="Select token" back={back} />
      <Well icon={<Search size={18} aria-hidden />} className="sndField sndSearch">
        <input type="search" aria-label="Search tokens" placeholder="Search token name" value={query} onChange={(e) => setQuery(e.target.value)} />
      </Well>
      <div className="sndList shdTokens">
        {found.map((s) => (
          <button type="button" className="sndRow" key={s} onClick={() => choose(s)}>
            <NetworkIcon symbol={s} size={40} />
            <span>
              <strong>{s}</strong>
              <small>{nameOf(s)}</small>
            </span>
            <span className="shdSides">
              <small className={mode === "shield" ? "shdFrom" : ""}>
                Public <b>{sideText(pub, s, hidden)}</b>
              </small>
              <small className={mode === "unshield" ? "shdFrom" : ""}>
                Private <b>{sideText(priv, s, hidden)}</b>
              </small>
            </span>
          </button>
        ))}
      </div>
      {!found.length && <p className="sndNote">No token matches “{query.trim()}”</p>}
      <p className="sndNote">
        {mode === "shield" ? "Shield takes from your public balance." : "Unshield takes from your private balance."}
      </p>
    </div>
  );
}

export default function ShieldPage({ back, changed, initial }: { back: () => void; changed: () => void; initial?: "shield" | "unshield" }) {
  const { hidden } = useHideBalances();
  const demo = coreMode() === "demo";
  const { pub, priv, retry, failed } = useBalances();
  const [mode, setMode] = useState<Mode>(initial ?? "shield");
  const [view, setView] = useState<"form" | "token">("form");
  const [chosen, setChosen] = useState<AssetSymbol>();
  const [text, setText] = useState("");
  const [progress, setProgress] = useState("");
  // Sent, not confirmed yet: the transaction, for its BscScan link (live).
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  /** The error was that nothing can pay the network fee: the ways out, as buttons. */
  const [gasHelp, setGasHelp] = useState(false);
  /** A calm note, e.g. after the confirmation sheet was cancelled. */
  const [notice, setNotice] = useState("");
  const [done, setDone] = useState<{ mode: Mode; symbol: AssetSymbol; amount: string; demo: boolean; hashes: string[]; at: number } | null>(null);

  const source = mode === "shield" ? pub : priv;
  const loaded = Array.isArray(source);
  // With "Cover network fees automatically" on, the core plans the fee before the sheet (a drip from the gas account, or
  // a top-up first), so Max shields all the BNB; off, it keeps 0.01 tBNB at the address for fees (gas.ts mainBnbReserve).
  const reserve = mainBnbReserve();
  // Unshielding USDC with no BNB and an empty gas account: the fee is paid by topping the gas account up from what
  // stays, so Max leaves that much (gas.ts usdcMaxKeep).
  const usdcKeep = mode === "unshield" ? usdcMaxKeep() : 0n;
  /** What can cross in this direction: for BNB shields, the native balance less any reserve. */
  const available = (s: AssetSymbol) => {
    if (!Array.isArray(source)) return 0n;
    const have = amountIn(source, s);
    if (mode === "shield" && s === "BNB") return have > reserve ? have - reserve : 0n;
    if (s === "USDC" && usdcKeep > 0n) return have > usdcKeep ? have - usdcKeep : 0n;
    return have;
  };
  // Until the user picks one, start on the first token with something to move (once the balances are in).
  const symbol: AssetSymbol | undefined = chosen ?? (loaded ? (SYMBOLS.find((s) => available(s) > 0n) ?? "USDC") : undefined);
  const max = symbol ? available(symbol) : 0n;
  const decimals = symbol ? (ASSETS[symbol]?.decimals ?? 6) : 6;

  const typed = Number(text) || 0;
  const amount = typed > 0 && symbol ? parseAmount(text, decimals) : 0n;
  const held = symbol && Array.isArray(source) ? amountIn(source, symbol) : 0n;
  const short = loaded && amount > max;
  const intoReserve = short && amount <= held && ((mode === "shield" && symbol === "BNB") || (symbol === "USDC" && usdcKeep > 0n));
  const price = (() => {
    if (!symbol) return 0;
    for (const side of [pub, priv]) {
      const b = Array.isArray(side) ? side.find((x) => x.asset === symbol) : undefined;
      if (b?.usd && b.amount) return b.usd / (Number(b.amount) / 10 ** decimals);
    }
    return tokens.find((t) => t.symbol === symbol)?.price ?? 0;
  })();
  const nativeBnb = Array.isArray(pub) ? amountIn(pub, "BNB") : null;
  // Only with the switch off: on, the core plans the fee itself (a drip, or a top-up first) and says so if nothing can pay.
  const lowGas = !demo && !autoGasEnabled() && nativeBnb !== null && nativeBnb < LOW_GAS;
  const ready = !!symbol && loaded && amount > 0n && !short && !progress;
  const verb = mode === "shield" ? "Shield" : "Unshield";

  const openTokens = () => {
    setView("token");
    pushBack(() => setView("form"));
  };
  const toForm = () => goBack() || setView("form");
  const switchTo = (m: Mode) => {
    if (m === mode || progress) return;
    setMode(m);
    setText("");
    setError("");
  };

  async function submit() {
    if (!ready || !symbol) return;
    setError("");
    setGasHelp(false);
    setNotice("");
    setProgress("Waiting for you to confirm…");
    // Every transaction it sends (a WBNB deposit and an approval may come before the wrap), each linked when done.
    const sent: string[] = [];
    const onProgress = (p: Progress) => {
      setProgress(p.detail ?? STEP_TEXT[p.step]);
      if (p.hash) {
        sent.push(p.hash);
        setPending(p.hash);
      }
    };
    const intent = shieldIntent(mode, symbol, fmt(symbol, amount));
    try {
      const snap = await getSnap();
      const r = mode === "shield" ? await snap.payments.shield(symbol, amount, { onProgress, intent }) : await snap.payments.unshield(symbol, amount, { onProgress, intent });
      setDone({ mode, symbol, amount: fmt(symbol, amount), demo: snap.config.mode === "mock", hashes: [...sent, r.hash], at: Date.now() });
      changed();
    } catch (e) {
      // Cancelled in the confirmation sheet: nothing went out, and the page is ready to try again.
      if (isCancel(e)) setNotice("Cancelled. Nothing was sent.");
      // Chain errors carry a long technical dump in `message`; their `shortMessage` is the readable part.
      else {
        let text = errorText(e);
        // Shielding all the BNB, or unshielding all the USDC, left nothing for the fee: say how much to leave.
        if (isNoMainGas(e) && amount === held && symbol === "BNB" && mode === "shield") text += ". Shield a little less, leaving about 0.01 tBNB for the fee.";
        else if (isNoMainGas(e) && amount === held && symbol === "USDC") text += ". Unshield 1 USDC less: it can top up your gas account for the fee.";
        setError(text);
        setGasHelp(mainGasHelp(e));
      }
    }
    setProgress("");
    setPending(undefined);
  }

  if (done)
    return (
      <section className="dkCard snd">
        <div className="sndBody sndDone" role="status">
          <h1>
            {done.mode === "shield" ? "Shielded" : "Unshielded"} {done.amount} {done.symbol}
          </h1>
          {/* The same ticket as a send's (SendMotion): the coin into the private balance, or out to the public one. */}
          <DoneTicket
            pill={done.mode === "shield" ? "Shielded" : "Unshielded"}
            symbol={done.symbol}
            lock={done.mode === "shield"}
            end={done.mode === "shield" ? "Private" : "Public"}
            title={done.mode === "shield" ? "Into your private balance" : "To your public balance"}
            at={done.at}
          />
          {done.mode === "shield" ? (
            <p className="sndNote">It’s in your private balance now. The amount you shielded is public on the chain.</p>
          ) : done.demo ? (
            <p className="sndNote">The tokens are public at your address now, and so is the amount.</p>
          ) : (
            <p className="sndNote">
              The SNAP! server finishes the release: your public {done.symbol === "BNB" ? "WBNB" : done.symbol} arrives at your
              address within a few minutes.{" "}
              {done.symbol === "BNB" &&
                "It comes back as WBNB (wrapped BNB): it counts in your public BNB and shielding BNB uses it first, but network fees need tBNB itself. "}
              The amount is public.
            </p>
          )}
          {done.demo && <p className="sndNote">This is the demo wallet, so no real funds moved.</p>}
          <TxLink hashes={done.hashes} showHash className="txBlock" />
          <footer className="sndFoot">
            <button type="button" className="key primary lg wide" onClick={back}>
              Done
            </button>
          </footer>
        </div>
      </section>
    );

  if (view === "token")
    return (
      <section className="dkCard snd">
        <TokenList
          mode={mode}
          pub={pub}
          priv={priv}
          back={toForm}
          choose={(s) => {
            if (s !== symbol) setText("");
            setChosen(s);
            setError("");
            toForm();
          }}
        />
      </section>
    );

  const fromSide = mode === "shield" ? pub : priv;
  const toSide = mode === "shield" ? priv : pub;
  return (
    <section className="dkCard snd">
      <form
        className="sndBody"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Head title="Shield" back={back} disabled={!!progress}>
          <p className="shdSub">Main account</p>
        </Head>

        <div className="shdSwitch" role="tablist" aria-label="Direction">
          {(["shield", "unshield"] as const).map((m) => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} disabled={!!progress} onClick={() => switchTo(m)}>
              {m === "shield" ? "Shield" : "Unshield"}
            </button>
          ))}
        </div>
        <p className="shdLead">
          {mode === "shield"
            ? "Move public tokens at your address into your private balance."
            : "Move private tokens back to public ones at your address."}
        </p>

        <h2 className="fieldLabel" id="shd-amount">
          Amount
        </h2>
        <div className="amountWell sndBox" data-invalid={short ? "true" : undefined}>
          <div className="amountTop">
            <input
              inputMode="decimal"
              aria-labelledby="shd-amount"
              placeholder="0"
              autoComplete="off"
              value={text}
              disabled={!!progress}
              aria-invalid={short}
              onChange={(e) => {
                const next = e.target.value.replace(/,/g, "");
                if (new RegExp(`^\\d{0,12}(\\.\\d{0,${decimals}})?$`).test(next)) setText(next);
                // Keep the token the amount was typed for, even if fresher balances would pick another.
                if (!chosen && symbol) setChosen(symbol);
                setError("");
              }}
            />
            <button
              type="button"
              className="key tokenPick sndToken"
              aria-label={`Token: ${symbol ?? "loading"}. Change`}
              onClick={openTokens}
              disabled={!!progress}
            >
              {symbol ? (
                <>
                  <NetworkIcon symbol={symbol} size={28} />
                  {symbol}
                </>
              ) : (
                "Loading…"
              )}
              <ChevronDown size={16} aria-hidden />
            </button>
          </div>
          <div className="amountFoot sndUnder">
            <span>{price ? `≈ ${usd(typed * price)}` : ""}</span>
            {symbol && loaded ? (
              <span className="sndBal">
                <span className="sndBalLabel">{mode === "shield" ? "Public" : "Private"}</span>
                <button
                  type="button"
                  className="sndMax"
                  title={mode === "shield" && symbol === "BNB" && reserve > 0n ? "Use all but 0.01 tBNB" : symbol === "USDC" && usdcKeep > 0n ? "Use all but 1 USDC" : "Use the whole balance"}
                  aria-label={`Available ${mask(hidden, fmt(symbol, max))} ${symbol}. Use all of it`}
                  disabled={!!progress || !max}
                  onClick={() => {
                    setText(plain(symbol, max));
                    setChosen(symbol);
                    setError("");
                  }}
                >
                  <span>{mask(hidden, fmt(symbol, max))}</span>
                  <span className="sndMaxKey" aria-hidden />
                </button>
              </span>
            ) : (
              <span>{source === "error" ? "—" : "Loading…"}</span>
            )}
          </div>
        </div>

        {symbol && (
          <div className="shdRoute" aria-label="Where it moves">
            <div>
              <Chip kind={mode === "shield" ? "public" : "private"}>From {mode === "shield" ? "public" : "private"}</Chip>
              <b>
                {sideText(fromSide, symbol, hidden)} {symbol}
              </b>
            </div>
            <span className="shdArrow" aria-hidden>
              <ArrowDown size={16} />
            </span>
            <div>
              <Chip kind={mode === "shield" ? "private" : "public"}>To {mode === "shield" ? "private" : "public"}</Chip>
              <b>
                {sideText(toSide, symbol, hidden)} {symbol}
              </b>
            </div>
          </div>
        )}

        {short && (
          <p className="sndError" role="alert">
            {intoReserve
              ? symbol === "BNB"
                ? "Keep 0.01 tBNB at your address for network fees"
                : "Keep 1 USDC to top up your gas account for the network fee"
              : `Not enough ${mode === "shield" ? "public" : "private"} ${symbol}`}
          </p>
        )}
        {error && (
          <div className="sndError" role="alert">
            {error}
            {gasHelp && <MainGasActions />}
          </div>
        )}
        {notice && (
          <p className="sndNote" role="status">
            {notice}
          </p>
        )}
        {failed && (
          <p className="sndError" role="alert">
            Couldn’t read all your balances.{" "}
            <button type="button" className="key ghost sm shdRetry" onClick={retry} disabled={!!progress}>
              <RotateCw size={14} /> Try again
            </button>
          </p>
        )}

        <InfoRow icon={<Eye />} tone="butter" className="shdPublic">
          {mode === "shield"
            ? "The amount you shield is public as it crosses; what you do with it inside stays private."
            : "Unshielded tokens are public at your address, and the amount is public."}
        </InfoRow>
        {mode === "shield" && symbol === "BNB" && reserve > 0n && (
          <p className="sndNote">Max leaves 0.01 tBNB at your address to pay network fees.</p>
        )}
        {symbol === "USDC" && usdcKeep > 0n && <p className="sndNote">Max leaves 1 USDC to top up your gas account for the network fee.</p>}
        {mode === "unshield" && !demo && (
          <p className="sndNote">
            The SNAP! server releases the public tokens a few minutes after you unshield.
            {symbol === "BNB" && " BNB comes back as WBNB (wrapped BNB): it counts in your public BNB, but network fees need tBNB itself."}
          </p>
        )}
        {lowGas && (
          <p className="sndNote">Not enough BNB for the network fee: add BNB to your main account, or turn on Cover network fees automatically in Profile.</p>
        )}
        {demo && <p className="sndNote">This is the demo wallet: no real funds move.</p>}

        {progress && <TxLink hash={pending} label="Sent: view it on BscScan" className="txBlock" />}
        <footer className="sndFoot">
          <button className="key primary lg wide" disabled={!ready} aria-live="polite">
            {progress || verb}
          </button>
        </footer>
      </form>
    </section>
  );
}
