"use client";
// Send, as a full page: who it goes to, how much of which token, and one button. Choosing the recipient or the
// token opens a list in place of the form. Balances and the transfer come from the wallet core.
import { goBack, pushBack } from "./backStack";
import { useEffect, useState, type ReactNode } from "react";
import { ArrowDownUp, ArrowLeft, Check, ChevronDown, ChevronRight, ReceiptText, Search, ShieldCheck, UserRound, Wallet } from "lucide-react";
import { formatAmount, parseAmount, type AssetSymbol, type Progress } from "@snap/utils/mock";

import { signedPct, tokens, usd, type Account } from "./data";
import Dropdown from "./Dropdown";
import { TokenIcon } from "./Icons";
import { mask, useHideBalances } from "./privacy";
import { priceText, type Quotes } from "./quotes";
import { linkFrom } from "./payLinks";
import TxLink from "./TxLink";
import { cachedBalances, coreMode, getSnap, sendIntent, sendPrivately, sourceOf } from "./snap";
import { useQuotes } from "./useQuotes";
import { SaveContact } from "./AddressBook.tsx";
import { addressProblem, checkAddress, searchContacts, shortAddress, useAddressBook } from "./addressBook.ts";
import { isCancel } from "./ConfirmSheet";
import { errorText } from "./errors";
import { isGasStation, isNoMainGas, loadGasInfo, usdcMaxKeep } from "./gas";
import { MainGasActions, mainGasHelp } from "./GasActions";

interface Held {
  symbol: AssetSymbol;
  name: string;
  /** In the token's smallest unit (6 decimals). */
  amount: bigint;
  /** Dollars per token: the live price, or the core's own when there is none. */
  price?: number;
}
/** A full address whose capitals (if mixed) match its checksum. */
const isAddress = (text: string) => checkAddress(text) !== null;
const FULL = /^0x[0-9a-fA-F]{40}$/;
const units = (amount: bigint) => Number(amount) / 1e6;
const worth = (h: Held) => units(h.amount) * (h.price ?? 0);

/** The token last sent, so the next send starts with it. */
const LAST_TOKEN_KEY = "snap-send-token";
function lastToken(): string {
  try {
    return localStorage.getItem(LAST_TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}
function rememberToken(symbol: AssetSymbol) {
  try {
    localStorage.setItem(LAST_TOKEN_KEY, symbol);
  } catch {}
}
/** The token a new send starts with: the last one sent, else USDC, else whatever there is most of (by value). */
function defaultToken(held: Held[]): Held | undefined {
  for (const symbol of [lastToken(), "USDC"]) {
    const h = held.find((x) => x.symbol === symbol && x.amount > 0n);
    if (h) return h;
  }
  return held.find((x) => x.amount > 0n) ?? held[0];
}

/** What the button says while a send runs. The slow step (hiding the amount) counts its seconds. */
function stepText(p: Progress, seconds: number) {
  if (p.step === "encrypting") return `Hiding the amount… ${seconds} s`;
  return p.detail ?? `${p.step[0]!.toUpperCase()}${p.step.slice(1)}…`;
}

/** Seconds since `from`, ticking once a second while `from` is set. */
function useSeconds(from: number | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (from === null) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [from]);
  return from === null ? 0 : Math.max(0, Math.round((now - from) / 1000));
}

/** What the account holds, most valuable first. `null` while loading. */
function useHeld(account: Account, quotes: Quotes | null): Held[] | null {
  const source = sourceOf(account);
  const kind = source?.kind;
  const subWallet = source?.subWallet;
  // Start from the balances Home last loaded, then refresh them quietly.
  const [balances, setBalances] = useState<{ asset: AssetSymbol; amount: bigint; usd: number | null }[] | null>(() => cachedBalances(source) ?? null);
  useEffect(() => {
    if (!kind) return;
    let live = true;
    void getSnap()
      .then(async (snap) =>
        kind === "main"
          ? snap.balances.private()
          : ((await snap.subWallets.list()).find((w) => w.index === subWallet)?.balances ?? []),
      )
      .then((b) => live && setBalances(b), () => live && setBalances([]));
    return () => {
      live = false;
    };
  }, [kind, subWallet]);
  if (!balances) return null;
  return balances
    .map((b) => ({
      symbol: b.asset,
      name: tokens.find((t) => t.symbol === b.asset)?.name ?? b.asset,
      amount: b.amount,
      price: quotes?.[b.asset]?.price ?? (b.usd && b.amount ? b.usd / units(b.amount) : undefined),
    }))
    .sort((a, b) => worth(b) - worth(a));
}

/** Addresses this wallet has sent to, latest first. Gas-account top-ups (transfers to the gas station) are left out. */
function useRecent() {
  const [recent, setRecent] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    void Promise.all([getSnap().then((snap) => snap.activity.list({ limit: 50 })), loadGasInfo()])
      .then(
        ([items]) =>
          live && setRecent([...new Set(items.flatMap((a) => (a.kind === "send" && a.counterparty && !isGasStation(a.counterparty) ? a.counterparty : [])))].slice(0, 6)),
        () => {},
      );
    return () => {
      live = false;
    };
  }, []);
  return recent;
}

/** A token's icon with the network it is on. */
function NetworkIcon({ symbol, size }: { symbol: string; size: number }) {
  return (
    <span className="sndIcon">
      <TokenIcon symbol={symbol} size={size} color={tokens.find((t) => t.symbol === symbol)?.color} />
      <span className="sndNet" title="BNB Smart Chain testnet">
        <TokenIcon symbol="BNB" size={Math.round(size * 0.42)} />
      </span>
    </span>
  );
}

function Head({ title, back, disabled, children }: { title: string; back: () => void; disabled?: boolean; children?: ReactNode }) {
  return (
    <header className="sndHead">
      <button type="button" className="sndBack" aria-label="Back" onClick={back} disabled={disabled}>
        <ArrowLeft size={22} />
      </button>
      <div>
        <h1>{title}</h1>
        {children}
      </div>
    </header>
  );
}

function RecipientList({
  value,
  choose,
  back,
  payLink,
}: {
  value: string;
  choose: (address: string) => void;
  back: () => void;
  /** Opens a pasted payment link on the Pay page. */
  payLink?: (link: string) => void;
}) {
  const book = useAddressBook();
  const [text, setText] = useState(value);
  const recent = useRecent();
  const address = text.trim();
  const link = payLink ? linkFrom(address) : null;
  const valid = isAddress(address);
  // Contacts whose name or address contains what's typed; a full address shows only its own contact.
  const found = link ? [] : searchContacts(book.contacts, address);
  // One contact left from a name typed: Enter or the button picks it.
  const only = !valid && !link && !FULL.test(address) && address !== "" && found.length === 1 ? found[0] : undefined;
  // A full address with a wrong checksum is refused even if a contact matches part of it.
  const typo = FULL.test(address) && !valid;
  const wrong = address !== "" && !valid && !link && (typo || !found.length);
  return (
    <form
      className="sndBody"
      onSubmit={(e) => {
        e.preventDefault();
        if (link) payLink!(link);
        else if (valid) choose(address);
        else if (only) choose(only.address);
      }}
    >
      <Head title="Select address" back={back} />
      <input
        className="sndField"
        aria-label="Recipient: a contact's name or an address"
        placeholder={payLink ? "Name, 0x address or payment link" : "Name or 0x address"}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onFocus={(e) => e.target.select()}
        aria-invalid={wrong}
        autoComplete="off"
        spellCheck={false}
        autoFocus
      />
      {wrong && (
        <p className="sndError" role="alert">
          {typo ? (
            addressProblem(address)
          ) : (
            <>
              {book.contacts.length > 0 && "No contact matches. "}Enter a full address (0x and 40 characters){payLink ? " or a SNAP! payment link" : ""}
            </>
          )}
        </p>
      )}
      {valid && <SaveContact key={address.toLowerCase()} address={address} />}
      {link && (
        <p className="sndNote">
          <ReceiptText size={15} /> A payment request. Open it to see what it asks for before you pay.
        </p>
      )}
      {found.length > 0 && (
        <>
          <h2>Contacts</h2>
          <div className="sndList">
            {found.map((c) => (
              <button type="button" className="sndRow" key={c.address} onClick={() => choose(c.address)} title={c.address}>
                <span className="sndPerson">
                  <UserRound size={18} />
                </span>
                <span className="abWho">
                  <strong>{c.name}</strong>
                  <small>{shortAddress(c.address)}</small>
                </span>
              </button>
            ))}
          </div>
        </>
      )}
      {recent.length > 0 && (
        <>
          <h2>Recent</h2>
          <div className="sndList">
            {recent.map((a) => {
              const name = book.find(a)?.name;
              return (
                <button type="button" className="sndRow" key={a} onClick={() => choose(a)} title={name ? a : undefined}>
                  <span className="sndPerson">
                    <UserRound size={18} />
                  </span>
                  {name ? (
                    <span className="abWho">
                      <strong>{name}</strong>
                      <small>{shortAddress(a)}</small>
                    </span>
                  ) : (
                    <span className="sndAddress">{a}</span>
                  )}
                </button>
              );
            })}
          </div>
        </>
      )}
      <footer className="sndFoot">
        <button className="primary" disabled={!valid && !link && !only}>
          {link ? "Open payment request" : only ? `Use ${only.name}` : "Use this address"}
        </button>
      </footer>
    </form>
  );
}

function TokenList({ held, quotes, choose, back }: { held: Held[]; quotes: Quotes | null; choose: (symbol: AssetSymbol) => void; back: () => void }) {
  const [query, setQuery] = useState("");
  const { hidden } = useHideBalances();
  const words = query.trim().toLowerCase();
  const found = held.filter((h) => `${h.symbol} ${h.name}`.toLowerCase().includes(words));
  return (
    <div className="sndBody">
      <Head title="Select token" back={back} />
      <label className="sndField sndSearch">
        <Search size={18} />
        <input type="search" aria-label="Search tokens" placeholder="Search token name" value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      <div className="sndList">
        {found.map((h) => {
          const change = quotes?.[h.symbol]?.change;
          return (
            <button type="button" className="sndRow" key={h.symbol} onClick={() => choose(h.symbol)}>
              <NetworkIcon symbol={h.symbol} size={40} />
              <span>
                <strong>{h.symbol}</strong>
                <small>{mask(hidden, formatAmount(h.amount))}</small>
              </span>
              <span className="sndWorth">
                <strong>{h.price === undefined ? "—" : mask(hidden, usd(worth(h)))}</strong>
                {h.price !== undefined && (
                  <small>
                    {priceText({ price: h.price, currency: "USD" })}
                    {change !== undefined && (
                      <b className={change >= 0.005 ? "up" : change <= -0.005 ? "down" : ""}> ({signedPct(change)})</b>
                    )}
                  </small>
                )}
              </span>
            </button>
          );
        })}
      </div>
      {!found.length && <p className="sndNote">No token matches “{query.trim()}”</p>}
    </div>
  );
}

export default function SendPage({
  accounts,
  active,
  select,
  sent,
  back,
  payLink,
}: {
  accounts: Account[];
  active: number;
  select: (i: number) => void;
  /** Called once a transfer has gone through, so balances reload. */
  sent: () => void;
  back: () => void;
  /** Opens a payment link pasted as the recipient. */
  payLink?: (link: string) => void;
}) {
  const account = accounts[active]!;
  const { quotes } = useQuotes();
  const { hidden } = useHideBalances();
  const held = useHeld(account, quotes);
  const [view, setView] = useState<"form" | "to" | "token">("form");
  const openView = (v: "to" | "token") => {
    setView(v);
    pushBack(() => setView("form"));
  };
  const toForm = () => goBack() || setView("form");
  const [to, setTo] = useState("");
  const [chosen, setChosen] = useState<AssetSymbol>();
  const [text, setText] = useState("");
  // The finished send's transaction, for its BscScan link (kept apart from `done` to keep this change small).
  const [sentHash, setSentHash] = useState<string>();
  const [inDollars, setInDollars] = useState(false);
  const [progress, setProgress] = useState("");
  /** The core's step while a send runs, and when it started (for the seconds on the slow one). */
  const [step, setStep] = useState<{ progress: Progress; at: number } | null>(null);
  const seconds = useSeconds(step?.at ?? null);
  const [error, setError] = useState("");
  /** The error was that nothing can pay the network fee: the ways out, as buttons. */
  const [gasHelp, setGasHelp] = useState(false);
  /** A calm note, e.g. after the confirmation sheet was cancelled. */
  const [notice, setNotice] = useState("");
  const [done, setDone] = useState<{ amount: string; to: string; demo: boolean } | null>(null);
  const book = useAddressBook();
  const contact = to ? book.find(to) : undefined;

  const token = (chosen && held?.find((h) => h.symbol === chosen)) || (held ? defaultToken(held) : undefined);
  const price = token?.price;
  // The amount in tokens, whichever way it was typed. Dollars round down, so they never exceed what was typed.
  const typed = Number(text) || 0;
  const tokenText = inDollars ? (price ? (Math.floor((typed / price) * 1e6) / 1e6).toFixed(6) : "0") : text;
  const amount = typed > 0 ? parseAmount(tokenText) : 0n;
  const short = !!token && amount > token.amount;
  // The core sends privately from the main account only.
  const canSend = sourceOf(account)?.kind === "main";
  const live = coreMode() === "live";
  const ready = canSend && !!token && isAddress(to) && amount > 0n && !short && !progress;

  // Sending all the USDC with no BNB and an empty gas account leaves nothing to pay the fee with: Max keeps the
  // smallest gas-account top-up (gas.ts usdcMaxKeep).
  const keep = token?.symbol === "USDC" ? usdcMaxKeep() : 0n;
  const maxAmount = token ? (token.amount > keep ? token.amount - keep : 0n) : 0n;

  async function submit() {
    if (!ready || !token) return;
    setError("");
    setGasHelp(false);
    setNotice("");
    setProgress("Waiting for you to confirm…");
    const text = formatAmount(amount);
    try {
      const r = await sendPrivately(
        token.symbol,
        to,
        text,
        (p) => {
          setStep((s) => (s?.progress.step === p.step ? { progress: p, at: s.at } : { progress: p, at: Date.now() }));
          setProgress(p.detail ?? p.step);
        },
        sendIntent(token.symbol, to, text, contact?.name),
      );
      setSentHash(r.hash);
      rememberToken(token.symbol);
      const demo = (await getSnap()).config.mode === "mock";
      setDone({ amount: `${text} ${token.symbol}`, to, demo });
      sent();
    } catch (e) {
      // Cancelled in the confirmation sheet: nothing went out, and the form is ready to try again.
      if (isCancel(e)) setNotice("Cancelled. Nothing was sent.");
      else {
        let text = errorText(e);
        if (isNoMainGas(e) && token.symbol === "USDC" && amount === token.amount) text += ". Send 1 USDC less: it can top up your gas account for the fee.";
        setError(text);
        setGasHelp(mainGasHelp(e));
      }
    }
    setStep(null);
    setProgress("");
  }

  if (done)
    return (
      <section className="dkCard snd">
        <div className="sndBody sndDone" role="status">
          <span className="sndTick">
            <Check size={34} />
          </span>
          <h1>Sent {done.amount}</h1>
          {book.find(done.to)?.name && <p className="abSentTo">To {book.find(done.to)?.name}</p>}
          <p className="sndAddress">{done.to}</p>
          <p className="sndNote">
            Only you and the recipient can see the amount.{done.demo && " This is the demo wallet, so no real funds moved."}
          </p>
          {/* Merging the send animation (SentTicket): keep this link, passing sentHash into the ticket. */}
          <TxLink hash={sentHash} showHash className="txBlock" />
          <footer className="sndFoot">
            <button type="button" className="primary" onClick={back}>
              Done
            </button>
          </footer>
        </div>
      </section>
    );

  if (view === "to")
    return (
      <section className="dkCard snd">
        <RecipientList
          value={to}
          back={toForm}
          payLink={payLink}
          choose={(a) => {
            setTo(a);
            setError("");
            setNotice("");
            toForm();
          }}
        />
      </section>
    );

  if (view === "token" && held)
    return (
      <section className="dkCard snd">
        <TokenList
          held={held}
          quotes={quotes}
          back={toForm}
          choose={(symbol) => {
            if (symbol !== token?.symbol) setText("");
            setChosen(symbol);
            setError("");
            setNotice("");
            toForm();
          }}
        />
      </section>
    );

  return (
    <section className="dkCard snd">
      <form
        className="sndBody"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Head title="Send" back={back} disabled={!!progress}>
          <Dropdown
            className="scopeDropdown"
            ariaLabel="Account to send from"
            value={String(active)}
            onChange={(v) => select(Number(v))}
            options={accounts.map((a, i) => ({ value: String(i), label: a.name }))}
          />
        </Head>

        <h2>To</h2>
        <button type="button" className="sndTo" onClick={() => openView("to")} disabled={!!progress}>
          <span className="sndPerson">
            <UserRound size={21} />
          </span>
          {contact ? (
            <span className="abWho" title={contact.address}>
              <strong>{contact.name}</strong>
              <small>{shortAddress(contact.address)}</small>
            </span>
          ) : to ? (
            <span className="sndAddress">{to}</span>
          ) : (
            <b>Select address</b>
          )}
          <ChevronRight size={20} />
        </button>

        <h2 id="send-amount">Amount</h2>
        <div className="sndBox">
          <div>
            <label className="sndAmount">
              {inDollars && <span>$</span>}
              <input
                inputMode="decimal"
                aria-labelledby="send-amount"
                placeholder="0"
                autoComplete="off"
                value={text}
                disabled={!!progress}
                aria-invalid={short}
                onChange={(e) => {
                  const next = e.target.value.replace(/,/g, "");
                  if ((inDollars ? /^\d{0,12}(\.\d{0,2})?$/ : /^\d{0,12}(\.\d{0,6})?$/).test(next)) setText(next);
                  setError("");
                  setNotice("");
                }}
              />
            </label>
            <button type="button" className="sndToken" aria-label={`Token: ${token?.symbol ?? "loading"}. Change`} onClick={() => openView("token")} disabled={!held?.length || !!progress}>
              {token ? (
                <>
                  <NetworkIcon symbol={token.symbol} size={30} />
                  {token.symbol}
                </>
              ) : held ? (
                "No tokens"
              ) : (
                "Loading…"
              )}
              <ChevronDown size={18} />
            </button>
          </div>
          <div className="sndUnder">
            <span>
              {inDollars ? `${formatAmount(amount)} ${token?.symbol ?? ""}` : usd(typed * (price ?? 0))}
              <button
                type="button"
                className="sndFlip"
                aria-label={inDollars ? `Enter the amount in ${token?.symbol}` : "Enter the amount in dollars"}
                title={inDollars ? `Enter the amount in ${token?.symbol}` : "Enter the amount in dollars"}
                disabled={!price || !!progress}
                onClick={() => {
                  setText(typed > 0 ? (inDollars ? formatAmount(amount).replace(/,/g, "") : (typed * price!).toFixed(2)) : "");
                  setInDollars(!inDollars);
                }}
              >
                <ArrowDownUp size={13} />
              </button>
            </span>
            {token && (
              <button
                type="button"
                className="sndMax"
                title={keep > 0n ? "Use all but 1 USDC" : "Use the whole balance"}
                aria-label={`Balance ${mask(hidden, formatAmount(token.amount))} ${token.symbol}. Use ${keep > 0n ? "all but 1 USDC" : "all of it"}`}
                disabled={!!progress || !maxAmount}
                onClick={() => {
                  setInDollars(false);
                  setText(formatAmount(maxAmount).replace(/,/g, ""));
                }}
              >
                <Wallet size={15} />
                {mask(hidden, formatAmount(token.amount))}
              </button>
            )}
          </div>
        </div>
        {short && (
          <p className="sndError" role="alert">
            Not enough {token.symbol} in this account
          </p>
        )}
        {keep > 0n && <p className="sndNote">Max leaves 1 USDC to top up your gas account for the network fee.</p>}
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
        {!canSend && sourceOf(account) && (
          <p className="sndNote">Accounts can’t send from here yet. Switch to your main account above.</p>
        )}
        {canSend && (
          <p className="sndPrivate">
            <ShieldCheck size={16} aria-hidden />
            <span>
              Private send: only you and the recipient can see the amount.
              {live && " Hiding it takes about 20 s after you confirm."}
            </span>
          </p>
        )}

        <footer className="sndFoot">
          <button className="primary" disabled={!ready} aria-live="polite">
            {step ? stepText(step.progress, seconds) : progress || "Send"}
          </button>
        </footer>
      </form>
    </section>
  );
}
