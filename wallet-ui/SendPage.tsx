"use client";
// Send, as a full page: who it goes to, how much of which token, and one button. Choosing the recipient or the
// token opens a list in place of the form. Balances and the transfer come from the wallet core.
import { goBack, pushBack } from "./backStack";
import { useEffect, useState, type ReactNode } from "react";
import { ArrowDownUp, ArrowLeft, ChevronDown, ChevronRight, Lock, ReceiptText, Search, UserRound } from "lucide-react";
import { formatAmount, parseAmount, type AssetSymbol, type Progress } from "@snap/utils/mock";

import { signedPct, tokens, usd, type Account } from "./data";
import Dropdown from "./Dropdown";
import { TokenIcon } from "./Icons";
import { mask, useHideBalances } from "./privacy";
import { priceText, type Quotes } from "./quotes";
import { linkFrom } from "./payLinks";
import { cachedBalances, coreMode, getSnap, sendIntent, sendPrivately, sourceOf } from "./snap";
import { useQuotes } from "./useQuotes";
import { SaveContact } from "./AddressBook.tsx";
import { addressProblem, checkAddress, searchContacts, shortAddress, useAddressBook } from "./addressBook.ts";
import { isCancel, signerVia } from "./ConfirmSheet";
import { errorText } from "./errors";
import { isGasStation, isNoMainGas, loadGasInfo, usdcMaxKeep } from "./gas";
import { MainGasActions, mainGasHelp } from "./GasActions";
import { APPROVED_MS, SendingScene, SentTicket, type SendPhase } from "./SendMotion";
import { Chip, InfoRow, Well } from "./Surfaces";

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

/** What the terminal says while a send runs. */
function stepText(p: Progress) {
  if (p.step === "encrypting") return "Hiding the amount…";
  return p.detail ?? `${p.step[0]!.toUpperCase()}${p.step.slice(1)}…`;
}

/** Which of the terminal's three steps a core step belongs to: hiding the amount, sending, confirming. */
function phaseOf(p: Progress): SendPhase {
  if (p.step === "encrypting") return 0;
  if (p.step === "signing" || p.step === "sending") return 1;
  return 2;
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
      <Well icon={<Search size={18} aria-hidden />} invalid={wrong} className="sndField">
        <input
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
      </Well>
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
        <p className="sndNote sndLinkNote">
          <ReceiptText size={15} aria-hidden /> A payment request. Open it to see what it asks for before you pay.
        </p>
      )}
      {found.length > 0 && (
        <>
          <h2>Contacts</h2>
          <div className="sndList">
            {found.map((c) => (
              <button type="button" className="sndRow" key={c.address} onClick={() => choose(c.address)} title={c.address}>
                <span className="sndPerson" aria-hidden>
                  {c.name[0]?.toUpperCase()}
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
                  <span className="sndPerson" aria-hidden>
                    {name ? name[0]?.toUpperCase() : <UserRound size={18} />}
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
        <button className="key primary lg wide" disabled={!valid && !link && !only}>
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
      <Well icon={<Search size={18} aria-hidden />} className="sndField sndSearch">
        <input type="search" aria-label="Search tokens" placeholder="Search token name" value={query} onChange={(e) => setQuery(e.target.value)} />
      </Well>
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
  const [done, setDone] = useState<{ amount: string; symbol: AssetSymbol; to: string; at: number; demo: boolean } | null>(null);
  /** The transfer went through: the terminal shows its tick for a moment before the ticket. */
  const [approved, setApproved] = useState(false);
  const book = useAddressBook();
  const contact = to ? book.find(to) : undefined;
  const recent = useRecent();
  // Main-account sends go through the Nym mixnet only when the network mode routes them there (Maximum).
  const viaNym = signerVia("main") === "nym";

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
      const at = Date.now();
      sent();
      setApproved(true);
      await new Promise((resolve) => setTimeout(resolve, APPROVED_MS));
      setDone({ amount: `${text} ${token.symbol}`, symbol: token.symbol, to, at, demo });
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
        <SentTicket {...done} hash={sentHash} name={book.find(done.to)?.name} close={back} />
      </section>
    );

  // The core reports its first step only once the sheet is confirmed. An error clears the step: the form is back.
  if (step && token)
    return (
      <section className="dkCard snd">
        <SendingScene
          amount={`${formatAmount(amount)} ${token.symbol}`}
          to={to}
          name={contact?.name}
          approved={approved}
          status={stepText(step.progress)}
          seconds={step.progress.step === "encrypting" ? seconds : undefined}
          phase={phaseOf(step.progress)}
          viaNym={viaNym}
        />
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

        <h2 className="fieldLabel">To</h2>
        <button type="button" className="key primary sndTo" onClick={() => openView("to")} disabled={!!progress}>
          <span className="sndPerson" aria-hidden>
            {contact ? contact.name[0]?.toUpperCase() : <UserRound size={20} />}
          </span>
          {contact ? (
            <span className="abWho" title={contact.address}>
              <strong>{contact.name}</strong>
              <small>{shortAddress(contact.address)}</small>
            </span>
          ) : to ? (
            <span className="sndToText">
              <small aria-hidden>Recipient</small>
              <span className="sndAddress">{to}</span>
            </span>
          ) : (
            <b>Select address</b>
          )}
          <ChevronRight size={20} aria-hidden />
        </button>

        <h2 className="fieldLabel" id="send-amount">
          Amount
        </h2>
        <div className="amountWell sndBox" data-invalid={short ? "true" : undefined}>
          <div className="amountTop">
            {inDollars && (
              <span className="sndCur" aria-hidden>
                $
              </span>
            )}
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
            <button type="button" className="key tokenPick sndToken" aria-label={`Token: ${token?.symbol ?? "loading"}. Change`} onClick={() => openView("token")} disabled={!held?.length || !!progress}>
              {token ? (
                <>
                  <NetworkIcon symbol={token.symbol} size={28} />
                  {token.symbol}
                </>
              ) : held ? (
                "No tokens"
              ) : (
                "Loading…"
              )}
              <ChevronDown size={16} aria-hidden />
            </button>
          </div>
          <div className="amountFoot sndUnder">
            <span>
              ≈ {inDollars ? `${formatAmount(amount)} ${token?.symbol ?? ""}` : usd(typed * (price ?? 0))}
              <button
                type="button"
                className="key icon sm sndFlip"
                aria-label={inDollars ? `Enter the amount in ${token?.symbol}` : "Enter the amount in dollars"}
                title={inDollars ? `Enter the amount in ${token?.symbol}` : "Enter the amount in dollars"}
                disabled={!price || !!progress}
                onClick={() => {
                  setText(typed > 0 ? (inDollars ? formatAmount(amount).replace(/,/g, "") : (typed * price!).toFixed(2)) : "");
                  setInDollars(!inDollars);
                }}
              >
                <ArrowDownUp size={14} />
              </button>
            </span>
            {token && (
              <span className="sndBal">
                <span className="sndBalLabel">Private</span>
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
                  <span>{mask(hidden, formatAmount(token.amount))}</span>
                  <span className="sndMaxKey" aria-hidden />
                </button>
              </span>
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
          <InfoRow icon={<Lock />} tone="mint" className="sndPrivate">
            <b>Private send:</b> only you and the recipient can see the amount.
            {live && " Hiding it takes about 20 s after you confirm."}
            <span className="sndChips">
              <Chip kind="private" />
              {viaNym && <Chip kind="nym" />}
            </span>
          </InfoRow>
        )}

        {!to && recent.length > 0 && !progress && (
          <>
            <h2 className="fieldLabel sndRecentLabel">Recent</h2>
            <div className="sndRecent">
              {recent.slice(0, 3).map((a, i) => {
                const name = book.find(a)?.name;
                return (
                  <button
                    type="button"
                    className="key"
                    key={a}
                    title={a}
                    onClick={() => {
                      setTo(a);
                      setError("");
                      setNotice("");
                    }}
                  >
                    <span className="sndAvatar" data-c={i % 3} aria-hidden>
                      {name ? name[0]?.toUpperCase() : <UserRound size={16} />}
                    </span>
                    <span>
                      {name ?? "Address"}
                      <small>…{a.slice(-4)}</small>
                    </span>
                  </button>
                );
              })}
            </div>
          </>
        )}

        <footer className="sndFoot">
          <button className="key primary lg wide" disabled={!ready} aria-live="polite">
            {progress || "Send"}
          </button>
        </footer>
      </form>
    </section>
  );
}
