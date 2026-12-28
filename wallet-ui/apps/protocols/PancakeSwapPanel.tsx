"use client";
// PancakeSwap inside SNAP!: everything PancakeSwap's contracts offer on BNB testnet, from the picked account.
// Swap (any listed or pasted token, best v2 route or a v3 pool, slippage and deadline), Liquidity (v2 add, remove and
// import; v3 positions), Farms (MasterChef v2 and v3) and Approvals. Every action is one confirmation sheet. Live,
// reads that name the account and every send go through snap.protocols on the account route (Nym, unbatched); pool
// reads name nobody and go on the public route (direct in Balanced), so a swap quote shows in about a second, computed
// on the device from the pools' reserves, while the account's balance is still being checked.
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowDownUp, CircleAlert, LoaderCircle, Search } from "lucide-react";
import type { AssetSymbol, ProtocolAdapters } from "@snap/utils/mock";

import {
  ReadError,
  Alerts,
  AmountInput,
  Balances,
  Cancelled,
  Card,
  ErrorText,
  Loading,
  Notes,
  Notice,
  Positions,
  ProgressSteps,
  Reload,
  Rows,
  Segmented,
  TokenSelect,
  NeedFunds,
  adapterOf,
  applyMoved,
  fmtUnits,
  fromAssetUnits,
  heldOf,
  holdingsOf,
  parseInput,
  plain,
  snapAssetOf,
  toAssetUnits,
  useAction,
  useProtocolState,
  Freshness,
  type PanelProps,
} from "./shared";
import { bnbReserveFor } from "../../gas";
import { mask } from "../../privacy";

type Pancake = ProtocolAdapters["pancakeswap"];
type A = Pancake["actions"];
type Quote = Awaited<ReturnType<A["quote"]>>;
type Token = Awaited<ReturnType<A["tokens"]>>[number];
type Overview = Awaited<ReturnType<A["overview"]>>;
type Settings = Awaited<ReturnType<A["settings"]>>;
type Lookup = Awaited<ReturnType<A["findToken"]>>;
type PairInfo = Awaited<ReturnType<A["pair"]>>;
type V3Quote = Awaited<ReturnType<A["v3Quote"]>>;
type V3Pool = Awaited<ReturnType<A["v3Pools"]>>[number];
type Approval = Awaited<ReturnType<A["approvals"]>>[number];
/**
 * A quote whose pool part is in but whose account part (balance, allowances: read through Nym in Balanced) isn't yet:
 * `enough` and `needsApproval` are provisional until `onAccount` brings the completed quote.
 */
const accountPending = (q: Quote | null) => !!(q as (Quote & { accountPending?: boolean }) | null)?.accountPending;
/** The adapter's quote with its `onAccount` callback (utils pancakeswap.ts: the completed quote once the account part is in). */
const quoteOf = (a: Pancake) =>
  a.actions.quote as unknown as (subWallet: number, p: Parameters<A["quote"]>[1], signal?: AbortSignal, o?: { onAccount?: (q: Quote) => void }) => Promise<Quote>;

type View = "swap" | "liquidity" | "farms" | "approvals";
const VIEWS: { value: View; label: string }[] = [
  { value: "swap", label: "Swap" },
  { value: "liquidity", label: "Liquidity" },
  { value: "farms", label: "Farms" },
  { value: "approvals", label: "Approvals" },
];
const SLIPPAGES = ["10", "50", "100", "300"] as const;
const RANGES = [
  { value: "0", label: "Full range" },
  { value: "50", label: "±50%" },
  { value: "20", label: "±20%" },
  { value: "5", label: "±5%" },
] as const;
/** Same limits as the adapter (utils/src/protocols/pancakeswap.ts). */
const WARN_IMPACT_BPS = 100;
const MAX_IMPACT_BPS = 300;
const GAS_RESERVE_WEI = 300_000_000_000_000n;
/**
 * Native BNB a form's Max keeps back for network fees: only when the holder's own BNB pays them (gas.ts bnbReserveFor):
 * none for an account paying in its USDC or WBNB or through the gas account, nor for the main account with "Cover
 * network fees automatically" on.
 */
const reserveFor = (subWallet: number, mode: "private" | "main") => bnbReserveFor(mode === "main" ? -1 : subWallet, GAS_RESERVE_WEI);

const pct = (bps: number) => `${(bps / 100).toFixed(bps < 100 ? 2 : 1)}%`;
const price = (n: number) => (!Number.isFinite(n) || n <= 0 ? "–" : n >= 1e9 ? n.toExponential(3) : n.toLocaleString("en-US", { maximumFractionDigits: n >= 100 ? 2 : n >= 1 ? 4 : n >= 0.0001 ? 8 : 12 }));
/** Plain decimal text (no separators) for an input, cut (not rounded) to 8 decimals so Max never exceeds the balance. */
const plainDecimal = (amount: bigint, decimals: number) => {
  const s = amount.toString().padStart(decimals + 1, "0");
  const w = s.slice(0, s.length - decimals);
  const f = s.slice(s.length - decimals).slice(0, 8).replace(/0+$/, "");
  return f ? `${w}.${f}` : w;
};
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** The amount typed, parsed for `decimals`, or an error message. */
function useParsed(text: string, decimals: number | undefined): { value: bigint | null; error: string } {
  if (!text.trim() || decimals === undefined) return { value: null, error: "" };
  try {
    return { value: parseInput(text, decimals), error: "" };
  } catch (e) {
    return { value: null, error: plain(e) };
  }
}

export default function PancakeSwapPanel({ subWallet, wallet, changed, hidden, app, mode = "private" }: PanelProps) {
  const { state, error: stateError, loading, reload, stale, savedAt } = useProtocolState("pancakeswap", subWallet, 30_000);
  const [meta, setMeta] = useState<Pancake["meta"] | null>(null);
  const [view, setView] = useState<View>("swap");
  const [tokens, setTokens] = useState<Token[]>([]);
  const [settings, setSettings] = useState<Settings>({ slippageBps: 100, deadlineMin: 10 });
  const [overview, setOverview] = useState<Overview | null>(null);
  const [overviewError, setOverviewError] = useState("");

  const loadTokens = useCallback(async () => setTokens(await (await adapterOf("pancakeswap")).actions.tokens()), []);
  const loadOverview = useCallback(async () => {
    try {
      setOverview(await (await adapterOf("pancakeswap")).actions.overview(subWallet));
      setOverviewError("");
    } catch (e) {
      setOverviewError(plain(e));
    }
  }, [subWallet]);
  useEffect(() => {
    void adapterOf("pancakeswap").then(async (a) => {
      setMeta(a.meta);
      setSettings(await a.actions.settings());
    });
    void loadTokens();
  }, [loadTokens]);
  useEffect(() => {
    setOverview(null);
    if (view !== "swap") void loadOverview();
  }, [view, loadOverview]);

  const refresh = useCallback(async () => {
    await Promise.all([reload(), view === "swap" ? Promise.resolve() : loadOverview()]);
    changed();
  }, [reload, loadOverview, view, changed]);

  const saveSettings = (s: Partial<Settings>) => {
    void adapterOf("pancakeswap")
      .then((a) => a.actions.saveSettings(s))
      .then(setSettings)
      .catch(() => undefined);
  };

  // SNAP!'s ERC-20s (USDC, the stocks) and native BNB (`gas`, in wei) from the account's shared balance read, at once,
  // so the swap card shows what Holdings shows; WBNB (inside the read's one BNB balance) and PancakeSwap's own tokens
  // from the platform's state.
  const balanceOf = useCallback(
    (t: Token | undefined) => {
      if (!t) return undefined;
      if (!t.address && t.source === "snap" && t.symbol === "BNB") return wallet.gas;
      const asset = t.address && t.source === "snap" ? snapAssetOf(t) : null;
      if (asset && asset !== "BNB") return fromAssetUnits(heldOf(wallet, asset), t.decimals, asset);
      return state?.balances.find((b) => b.symbol === t.symbol && (b.token ?? undefined) === t.address)?.amount;
    },
    [state, wallet],
  );
  // Every token, those the account holds first.
  const options = useMemo(() => {
    const rows = tokens.map((t) => {
      const b = balanceOf(t);
      return { value: t.id, label: t.source === "custom" ? `${t.symbol} (${short(t.address!)})` : t.symbol, held: b !== undefined && b > 0n, hint: b !== undefined && b > 0n ? mask(hidden, fmtUnits(b, t.decimals)) : t.source === "pancake" ? "test" : undefined };
    });
    return [...rows.filter((r) => r.held), ...rows.filter((r) => !r.held)].map(({ held: _held, ...o }) => o);
  }, [tokens, balanceOf, hidden]);
  const common = { subWallet, wallet, hidden, tokens, options, balanceOf, settings, refresh, mode, app };
  // SNAP!'s own tokens shown under holdings come from the shared read: the platform's copy of them is left out.
  const isSnapToken = (id: string) => {
    const t = tokens.find((x) => x.id === id);
    return t ? t.source === "snap" : false;
  };

  return (
    <div className="ppPanel">
      <Segmented<View> ariaLabel="PancakeSwap section" value={view} onChange={setView} options={VIEWS} />
      <div className="ppCols">
        {view === "swap" && <SwapCard {...common} saveSettings={saveSettings} onTokenAdded={loadTokens} />}
        {view === "liquidity" && <LiquidityCard {...common} overview={overview} overviewError={overviewError} />}
        {view === "farms" && <FarmsCard {...common} overview={overview} overviewError={overviewError} />}
        {view === "approvals" && <ApprovalsCard {...common} />}

        <Card title="Holdings" extra={<><Freshness stale={stale} loading={loading} savedAt={savedAt} /><Reload onClick={() => void reload()} loading={loading} /></>}>
          <ReadError text={stateError} onRetry={() => void reload()} loading={loading} />
          <Alerts alerts={state?.alerts} onRetry={() => void reload()} loading={loading} />
          <Balances balances={holdingsOf(wallet, state?.balances)} hidden={hidden} wallet={wallet} />
          {!state && !stateError && <Loading />}
          {state && (
            <>
              <Positions
                positions={state.positions.filter((p) => !(p.id.startsWith("token:") && isSnapToken(p.id.slice("token:".length))))}
                hidden={hidden}
                title="Other tokens and positions"
                empty="No PancakeSwap tokens or positions yet."
              />
              {mode !== "main" && <ToUsdc subWallet={subWallet} wallet={wallet} settings={settings} refresh={refresh} />}
            </>
          )}
        </Card>
      </div>
      <Notes notes={meta?.notes} mainNotes={meta?.mainNotes} mode={mode} />
    </div>
  );
}

interface Common {
  subWallet: number;
  wallet: PanelProps["wallet"];
  hidden: boolean;
  tokens: Token[];
  options: { value: string; label: string; hint?: string }[];
  balanceOf: (t: Token | undefined) => bigint | undefined;
  settings: Settings;
  refresh: () => Promise<void>;
  mode: "private" | "main";
  app: PanelProps["app"];
}

/** The SNAP! asset a PancakeSwap token is (USDC and the stocks as themselves, BNB and WBNB as BNB), or null. */
const assetOf = (t: Token | undefined): AssetSymbol | null => (t && t.source === "snap" ? snapAssetOf(t) : null);
/** "Price" when both tokens are SNAP!'s (their pools trade near the oracle price), else "Test price". */
const priceLabel = (a: Token | undefined, b: Token | undefined) => (a?.source === "snap" && b?.source === "snap" ? "Price" : "Test price");
/** What a swap moved, in SNAP!'s units, for the shared balances (applyMoved): its quote's amounts. */
function moved(q: Quote): { asset: AssetSymbol; amount: bigint }[] {
  const out: { asset: AssetSymbol; amount: bigint }[] = [];
  const from = assetOf(q.fromToken as Token);
  const to = assetOf(q.toToken as Token);
  if (from) out.push({ asset: from, amount: -toAssetUnits(q.amountIn, q.fromToken.decimals, from) });
  if (to) out.push({ asset: to, amount: toAssetUnits(q.amountOut, q.toToken.decimals, to) });
  return out;
}

// ------------------------------------------------------------------ swap

function SwapCard({ subWallet, wallet, hidden, tokens, options, balanceOf, settings, refresh, mode, app, saveSettings, onTokenAdded }: Common & { saveSettings: (s: Partial<Settings>) => void; onTokenAdded: () => Promise<void> }) {
  const action = useAction(refresh);
  const [from, setFrom] = useState("USDC");
  const [to, setTo] = useState("BNB");
  const [amount, setAmount] = useState("");
  const [unlimited, setUnlimited] = useState(false);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteError, setQuoteError] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [deadline, setDeadline] = useState(String(settings.deadlineMin));
  useEffect(() => setDeadline(String(settings.deadlineMin)), [settings.deadlineMin]);

  const F = tokens.find((t) => t.id === from);
  const T = tokens.find((t) => t.id === to);
  const fromBalance = balanceOf(F);
  const reserve = reserveFor(subWallet, mode);
  const { value: parsed, error: inputError } = useParsed(amount, F?.decimals);
  const maxText =
    fromBalance === undefined || !F
      ? undefined
      : (() => {
          const m = !F.address ? (fromBalance > reserve ? fromBalance - reserve : 0n) : fromBalance;
          return m > 0n ? plainDecimal(m, F.decimals) : undefined;
        })();

  useEffect(() => {
    setQuote(null);
    setQuoteError("");
    if (parsed === null) return;
    const ctl = new AbortController();
    setQuoting(true);
    // The pools' part answers first (public: direct in Balanced, computed on the device from the reserves); the
    // account's balance and allowances follow through Nym (onAccount), and Swap waits for them.
    // The completed quote (onAccount) is never replaced by the provisional one, whichever answers first.
    let complete = false;
    const t = setTimeout(() => {
      void adapterOf("pancakeswap")
        .then((a) =>
          quoteOf(a)(subWallet, { from, to, amountIn: parsed, slippageBps: settings.slippageBps }, ctl.signal, {
            onAccount: (q) => {
              if (ctl.signal.aborted) return;
              complete = true;
              setQuote(q);
            },
          }),
        )
        .then((q) => !ctl.signal.aborted && !complete && setQuote(q))
        .catch((e) => !ctl.signal.aborted && setQuoteError(plain(e)))
        .finally(() => !ctl.signal.aborted && setQuoting(false));
    }, 300);
    return () => {
      ctl.abort();
      clearTimeout(t);
      setQuoting(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subWallet, from, to, parsed?.toString(), settings.slippageBps]);

  const pickFrom = (t: string) => {
    if (t === to) setTo(from);
    setFrom(t);
    setAmount("");
  };
  const pickTo = (t: string) => {
    if (t === from) setFrom(to);
    setTo(t);
  };
  const flip = () => {
    setFrom(to);
    setTo(from);
    setAmount("");
  };

  const wrap = quote ? quote.kind === "wrap" || quote.kind === "unwrap" : (from === "BNB" && to === "WBNB") || (from === "WBNB" && to === "BNB");
  const tooBig = quote ? quote.impactBps >= MAX_IMPACT_BPS : false;
  // More of a SNAP! token than the account holds (native BNB keeps a little for fees unless they are sponsored): say
  // so, with "Add funds" (the Accounts page), before any quote. Apps never top an account up themselves.
  const fromAsset = assetOf(F);
  const needRaw = parsed === null || !F ? null : F.address ? parsed : parsed + reserve;
  const short = needRaw !== null && fromBalance !== undefined && needRaw > fromBalance;
  // Never a swap on a provisional balance: Swap waits for the account's part of the quote.
  const checking = accountPending(quote);
  const canSwap = !!quote && !checking && quote.enough && !short && !tooBig && !action.busy && !quoting;
  const swap = () => {
    if (parsed === null) return;
    action.clear();
    void action.run(
      "swap",
      // The quote shown is passed along: the swap reuses it (same tokens and amount, recent) and opens its sheet at once.
      async (opts) =>
        (await adapterOf("pancakeswap")).actions.swap(
          subWallet,
          { from, to, amountIn: parsed, slippageBps: settings.slippageBps, deadlineMin: settings.deadlineMin, approveUnlimited: unlimited, walletLabel: wallet.label, quote: quote ?? undefined },
          opts,
        ),
      (r) => {
        setAmount("");
        // What moved shows in the shared balances at once, from the swap's own numbers.
        applyMoved(subWallet, moved(r.quote));
        return r.detail;
      },
    );
  };
  // In SNAP!'s units for NeedFunds, rounded up (a token with more decimals than SNAP!'s).
  const up = (x: bigint, asset: AssetSymbol) => {
    const exact = toAssetUnits(x, F!.decimals, asset);
    return fromAssetUnits(exact, F!.decimals, asset) < x ? exact + 1n : exact;
  };

  const rows = quote && T
    ? [
        { label: wrap ? "You receive" : "You receive about", value: `${fmtUnits(quote.amountOut, T.decimals, 6)} ${T.symbol}` },
        ...(wrap
          ? []
          : [
              { label: "At least", value: `${fmtUnits(quote.minOut, T.decimals, 6)} ${T.symbol}` },
              { label: priceLabel(quote.fromToken, T), value: `1 ${quote.fromToken.symbol} = ${price(quote.price)} ${T.symbol}` },
              { label: "Price impact", value: <span style={quote.impactBps >= WARN_IMPACT_BPS ? { color: "var(--red, #d33)" } : undefined}>{pct(quote.impactBps)}</span> },
              { label: "Route", value: quote.route.join(" → ") },
              { label: "Pool", value: quote.kind === "v3" ? `v3, ${(quote.fee ?? 0) / 10_000}% fee` : `v2, 0.25% fee${quote.route.length > 2 ? " per hop" : ""}` },
            ]),
        ...(quote.needsApproval && !checking ? [{ label: "First", value: `Allow the router to use ${unlimited ? "any amount of" : "this"} ${quote.fromToken.symbol}` }] : []),
      ]
    : [];

  return (
    <Card title={wrap ? (from === "BNB" ? "Wrap BNB" : "Unwrap WBNB") : "Swap"} extra={<button type="button" className="key sm" onClick={() => setShowSettings((s) => !s)} aria-expanded={showSettings}>Settings</button>}>
      <div className="prForm">
        {showSettings && (
          <div className="prField" role="group" aria-label="Swap settings">
            <span className="prLabel">Slippage</span>
            <Segmented<string>
              ariaLabel="Slippage"
              value={String(settings.slippageBps)}
              onChange={(v) => saveSettings({ slippageBps: Number(v) })}
              disabled={!!action.busy}
              options={(SLIPPAGES as readonly string[]).concat(SLIPPAGES.includes(String(settings.slippageBps) as never) ? [] : [String(settings.slippageBps)]).map((s) => ({ value: s, label: `${Number(s) / 100}%` }))}
            />
            <AmountInput label="Deadline (minutes)" value={deadline} onChange={(v) => { setDeadline(v); const n = Number(v); if (Number.isInteger(n) && n >= 1 && n <= 60) saveSettings({ deadlineMin: n }); }} ariaLabel="Transaction deadline in minutes" symbol="min" />
            <p className="prHint">A swap is refused above {MAX_IMPACT_BPS / 100}% price impact, and reverts if it would pay less than the minimum or lands after the deadline.</p>
          </div>
        )}
        <AmountInput
          label="You pay"
          value={amount}
          onChange={(v) => {
            action.clear();
            setAmount(v);
          }}
          balance={fromBalance !== undefined && F ? `Balance ${mask(hidden, fmtUnits(fromBalance, F.decimals))} ${F.symbol}` : undefined}
          max={maxText}
          disabled={!!action.busy}
          ariaLabel={`Amount of ${F?.symbol ?? from} to pay`}
          token={<TokenSelect compact ariaLabel="Token to pay" value={from} options={options} onChange={pickFrom} />}
        />
        <div style={{ display: "flex", justifyContent: "center" }}>
          <button type="button" className="key sm icon" onClick={flip} aria-label="Swap the two tokens" disabled={!!action.busy}>
            <ArrowDownUp size={16} />
          </button>
        </div>
        <div className="prField">
          <span className="prLabel">
            You receive
            {balanceOf(T) !== undefined && T && <em>{`Balance ${mask(hidden, fmtUnits(balanceOf(T)!, T.decimals))} ${T.symbol}`}</em>}
          </span>
          <div className="prAmount">
            <input readOnly tabIndex={-1} aria-label={`Estimated ${T?.symbol ?? to} received`} placeholder="0.00" value={quote && T ? plainDecimal(quote.amountOut, T.decimals) : ""} />
            <TokenSelect compact ariaLabel="Token to receive" value={to} options={options} onChange={pickTo} />
          </div>
        </div>
        {!wrap && !showSettings && (
          <p className="prHint">
            Slippage {settings.slippageBps / 100}% · deadline {settings.deadlineMin} min
          </p>
        )}
        {inputError && amount.trim() && <p className="prHint">{inputError}</p>}
        {quoting && (
          <p className="prHint" role="status">
            <LoaderCircle size={13} className="prSpin" /> Getting a quote from PancakeSwap…
          </p>
        )}
        <ErrorText text={quoteError} />
        {quote && <Rows rows={rows} />}
        {quote && checking && (
          <p className="prHint" role="status">
            <LoaderCircle size={13} className="prSpin" /> Checking this account&apos;s balance…
          </p>
        )}
        {quote?.warnings.map((w) => (
          <p key={w} className="prHint" role="alert">
            <CircleAlert size={13} /> {w}
          </p>
        ))}
        {short && fromAsset && F && needRaw !== null ? (
          <NeedFunds appId={app.id} appName={app.name} wallet={wallet} asset={fromAsset} need={up(needRaw, fromAsset)} have={toAssetUnits(fromBalance ?? 0n, F.decimals, fromAsset)} hidden={hidden} />
        ) : (
          quote &&
          !checking &&
          !quote.enough && <ErrorText text={!quote.fromToken.address ? "Not enough BNB once the network-fee reserve is kept." : `${mode === "main" ? "Your main account" : wallet.label} doesn't hold that much ${quote.fromToken.symbol}.`} />
        )}
        {quote?.needsApproval && !checking && (
          <label className="prHint" style={{ display: "flex", gap: 8, alignItems: "center", cursor: "pointer" }}>
            <input type="checkbox" checked={unlimited} onChange={(e) => setUnlimited(e.target.checked)} disabled={!!action.busy} />
            Allow {quote.fromToken.symbol} once for all future swaps (unlimited; you can revoke it in Approvals)
          </label>
        )}
        {action.busy === "swap" ? (
          <ProgressSteps progress={action.progress} />
        ) : (
          <button type="button" className="key primary" onClick={swap} disabled={!canSwap}>
            {wrap ? (from === "BNB" ? "Wrap" : "Unwrap") : quote?.needsApproval && !checking ? `Allow ${quote.fromToken.symbol} and swap` : "Swap"}
          </button>
        )}
        <Cancelled show={action.cancelled} />
        <ErrorText text={action.error} />
        <Notice text={action.notice} hashes={action.hashes} />
        <PasteToken onAdded={async (id) => { await onTokenAdded(); setTo(id); }} />
        <p className="prHint">
          {mode === "main" ? (
            <>The swap is public at your main address: PancakeSwap and anyone reading the chain see the tokens and amounts, and that they are yours. Pools are thin: large swaps move the price.</>
          ) : (
            <>The swap is public at {wallet.label}&apos;s address: PancakeSwap and anyone reading the chain see the tokens and amounts.
            Nothing on chain links the account to you, since the relay funded it. Pools are thin: large swaps move the price.</>
          )}
        </p>
      </div>
    </Card>
  );
}

/** "Add a token by address": reads it on chain, shows warnings, saves it to the list. */
function PasteToken({ onAdded }: { onAdded: (id: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState<Lookup | null>(null);
  const [error, setError] = useState("");
  if (!open) {
    return (
      <button type="button" className="key sm" onClick={() => setOpen(true)}>
        <Search size={13} /> Add a token by address
      </button>
    );
  }
  const find = async () => {
    setBusy(true);
    setError("");
    setFound(null);
    try {
      setFound(await (await adapterOf("pancakeswap")).actions.findToken(text));
    } catch (e) {
      setError(plain(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="prField" role="group" aria-label="Add a token by address">
      <span className="prLabel">Token address</span>
      <div className="prAmount">
        <input placeholder="0x…" value={text} onChange={(e) => setText(e.target.value)} aria-label="Token contract address" spellCheck={false} />
        <button type="button" className="key sm prMax" onClick={() => void find()} disabled={busy || !text.trim()}>
          {busy ? <LoaderCircle size={13} className="prSpin" /> : "Find"}
        </button>
      </div>
      <ErrorText text={error} />
      {found && (
        <>
          <Rows rows={[{ label: "Token", value: `${found.token.symbol} · ${found.token.name}` }, { label: "Decimals", value: String(found.token.decimals) }, { label: "Pool", value: found.hasPool ? "Trades on PancakeSwap v2" : "No v2 pool found" }]} />
          {found.warnings.map((w) => (
            <p key={w} className="prHint" role="alert">
              <CircleAlert size={13} /> {w}
            </p>
          ))}
          <button
            type="button"
            className="key sm"
            onClick={() =>
              void (async () => {
                await (await adapterOf("pancakeswap")).actions.saveToken(found.token);
                await onAdded(found.token.id);
                setOpen(false);
                setText("");
                setFound(null);
              })()
            }
          >
            Add {found.token.symbol} to the list
          </button>
        </>
      )}
    </div>
  );
}

/** "Swap all to USDC": one action, one sheet, before returning funds through the relay. */
function ToUsdc({ subWallet, wallet, settings, refresh }: { subWallet: number; wallet: PanelProps["wallet"]; settings: Settings; refresh: () => Promise<void> }) {
  const action = useAction(refresh);
  return (
    <div className="prForm">
      {action.busy ? (
        <ProgressSteps progress={action.progress} />
      ) : (
        <button type="button" className="key sm" onClick={() => void action.run("usdc", async (opts) => (await adapterOf("pancakeswap")).actions.toUsdc(subWallet, { slippageBps: settings.slippageBps, deadlineMin: settings.deadlineMin, walletLabel: wallet.label }, opts), (r) => `${r.detail}${r.skipped.length ? `. Left as they are: ${r.skipped.join(", ")}` : ""}`)}>
          Swap all to USDC
        </button>
      )}
      <Cancelled show={action.cancelled} />
      <ErrorText text={action.error} />
      <Notice text={action.notice} hashes={action.hashes} />
    </div>
  );
}

// ------------------------------------------------------------------ liquidity

type LiqMode = "v2" | "v3" | "import";

function LiquidityCard({ subWallet, wallet, hidden, tokens, options, balanceOf, settings, refresh, mode: lpMode, overview, overviewError }: Common & { overview: Overview | null; overviewError: string }) {
  const action = useAction(refresh);
  const [mode, setMode] = useState<LiqMode>("v2");
  const [a, setA] = useState("CAKE");
  const [b, setB] = useState("BNB");
  const [amountA, setAmountA] = useState("");
  const [amountB, setAmountB] = useState("");
  const [pair, setPair] = useState<PairInfo | null>(null);
  const [pools, setPools] = useState<V3Pool[]>([]);
  const [fee, setFee] = useState<string>("");
  const [range, setRange] = useState<string>("20");
  const [v3q, setV3q] = useState<V3Quote | null>(null);
  const [info, setInfo] = useState("");
  const [busyRead, setBusyRead] = useState(false);
  const TA = tokens.find((t) => t.id === a);
  const TB = tokens.find((t) => t.id === b);
  const pa = useParsed(amountA, TA?.decimals);
  const pb = useParsed(amountB, TB?.decimals);

  // The pool (v2) or its fee tiers (v3) whenever the pair changes.
  useEffect(() => {
    setPair(null);
    setPools([]);
    setV3q(null);
    setInfo("");
    if (a === b || mode === "import") return;
    let live = true;
    setBusyRead(true);
    void adapterOf("pancakeswap")
      .then(async (x) => {
        if (mode === "v2") {
          const p = await x.actions.pair(subWallet, a, b);
          if (live) setPair(p);
        } else {
          const list = await x.actions.v3Pools(a, b);
          if (!live) return;
          setPools(list);
          setFee((f) => (list.some((p) => String(p.fee) === f) ? f : String((list.find((p) => p.farmPid) ?? list[0])?.fee ?? "")));
          if (!list.length) setInfo(`No ${TA?.symbol ?? a}-${TB?.symbol ?? b} v3 pool on testnet. Try CAKE and BNB.`);
        }
      })
      .catch((e) => live && setInfo(plain(e)))
      .finally(() => live && setBusyRead(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subWallet, a, b, mode]);

  // A v3 quote when the amount, tier or range changes.
  useEffect(() => {
    setV3q(null);
    if (mode !== "v3" || !fee || pa.value === null) return;
    let live = true;
    const t = setTimeout(() => {
      void adapterOf("pancakeswap")
        .then((x) => x.actions.v3Quote(subWallet, { a, b, fee: Number(fee) as 100, amountA: pa.value!, rangePct: Number(range) }))
        .then((q) => live && setV3q(q))
        .catch((e) => live && setInfo(plain(e)));
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subWallet, a, b, fee, range, pa.value?.toString(), mode]);

  const newPool = mode === "v2" && pair && (!pair.pair || pair.reserveA === 0n);
  const neededB = pair && !newPool && pa.value !== null && pair.reserveA > 0n ? (pa.value * pair.reserveB) / pair.reserveA : null;

  const addV2 = () =>
    void action.run(
      "add",
      async (opts) => (await adapterOf("pancakeswap")).actions.addLiquidity(subWallet, { a, b, amountA: pa.value!, amountB: newPool ? (pb.value ?? undefined) : undefined, slippageBps: settings.slippageBps, deadlineMin: settings.deadlineMin, walletLabel: wallet.label }, opts),
      (r) => {
        setAmountA("");
        setAmountB("");
        return r.detail;
      },
    );
  const addV3 = () =>
    void action.run(
      "add",
      async (opts) => (await adapterOf("pancakeswap")).actions.addV3(subWallet, { a, b, fee: Number(fee) as 100, amountA: pa.value!, rangePct: Number(range), slippageBps: settings.slippageBps, deadlineMin: settings.deadlineMin, walletLabel: wallet.label }, opts),
      (r) => {
        setAmountA("");
        return r.detail;
      },
    );
  const importPool = () =>
    void action.run(
      "import",
      async () => (await adapterOf("pancakeswap")).actions.importPool(subWallet, a, b),
      (p) => (p.lp > 0n ? `Found your ${p.tokenA.symbol}-${p.tokenB.symbol} liquidity: ${fmtUnits(p.lp, 18, 8)} LP` : `Tracking the ${p.tokenA.symbol}-${p.tokenB.symbol} pool (this account holds none of it yet)`),
    );

  const balA = balanceOf(TA);
  const balB = balanceOf(TB);
  const pairRows = pair
    ? [
        { label: "Pool", value: pair.pair ? `${TA?.symbol}-${TB?.symbol} v2 · ${short(pair.pair)}` : "No pool yet: you would create it" },
        ...(pair.pair && pair.price > 0 ? [{ label: priceLabel(TA, TB), value: `1 ${TA?.symbol} = ${price(pair.price)} ${TB?.symbol}` }] : []),
        ...(neededB !== null && TB ? [{ label: `${TB.symbol} needed`, value: `${fmtUnits(neededB, TB.decimals, 6)} ${TB.symbol}` }] : []),
        ...(pair.lp > 0n ? [{ label: "Your LP in the wallet", value: mask(hidden, `${fmtUnits(pair.lp, 18, 8)} LP`) }] : []),
      ]
    : [];
  const v3Rows = v3q
    ? [
        { label: `${v3q.tokenB.symbol} needed`, value: `${fmtUnits(v3q.amountB, v3q.tokenB.decimals, 6)} ${v3q.tokenB.symbol}` },
        { label: priceLabel(v3q.tokenA, v3q.tokenB), value: `1 ${v3q.tokenA.symbol} = ${price(v3q.price)} ${v3q.tokenB.symbol}` },
        { label: "Range", value: range === "0" ? "Full range" : `${price(v3q.priceLower)} – ${price(v3q.priceUpper)} ${v3q.tokenB.symbol}` },
        { label: "Farm", value: v3q.farmPid ? "This pool's positions can be staked for CAKE" : "None (fees only)" },
      ]
    : [];
  // Checked here too (the adapter refuses anyway), so the button says why before anything is signed.
  const reserve = reserveFor(subWallet, lpMode);
  const need = (t: Token | undefined, x: bigint | null) => (t && x !== null ? x + (t.address ? 0n : reserve) : null);
  const shortOf =
    mode !== "v2" || !pair
      ? null
      : [
          [TA, need(TA, pa.value), balA],
          [TB, need(TB, newPool ? pb.value : neededB), balB],
        ].find(([t, n, bal]) => t && n !== null && bal !== undefined && (n as bigint) > (bal as bigint))?.[0] as Token | undefined;
  const canAdd = mode === "v2" ? !!pair && pa.value !== null && (!newPool || pb.value !== null) && !shortOf : !!v3q && v3q.enough;

  return (
    <Card title="Liquidity">
      <div className="prForm">
        <Segmented<LiqMode> ariaLabel="Liquidity kind" value={mode} onChange={setMode} disabled={!!action.busy} options={[{ value: "v2", label: "Add v2" }, { value: "v3", label: "Add v3" }, { value: "import", label: "Import pool" }]} />
        {mode === "import" ? (
          <div className="prField">
            <span className="prLabel">Pool tokens</span>
            <div style={{ display: "flex", gap: 8 }}>
              <TokenSelect ariaLabel="First token" value={a} options={options} onChange={setA} />
              <TokenSelect ariaLabel="Second token" value={b} options={options} onChange={setB} />
            </div>
          </div>
        ) : (
          <>
            <AmountInput
              label="Deposit"
              value={amountA}
              onChange={(v) => {
                action.clear();
                setAmountA(v);
              }}
              balance={balA !== undefined && TA ? `Balance ${mask(hidden, fmtUnits(balA, TA.decimals))} ${TA.symbol}` : undefined}
              max={balA !== undefined && TA && balA > 0n ? plainDecimal(TA.address ? balA : balA > reserve ? balA - reserve : 0n, TA.decimals) : undefined}
              disabled={!!action.busy}
              ariaLabel={`Amount of ${TA?.symbol ?? a} to deposit`}
              token={<TokenSelect compact ariaLabel="First token" value={a} options={options} onChange={setA} />}
            />
            <div className="prField">
              <span className="prLabel">
                With
                {balB !== undefined && TB && <em>{`Balance ${mask(hidden, fmtUnits(balB, TB.decimals))} ${TB.symbol}`}</em>}
              </span>
              <div className="prAmount">
                <input
                  readOnly={!newPool}
                  placeholder={newPool ? "0.00" : "set by the pool"}
                  value={newPool ? amountB : mode === "v3" ? (v3q ? plainDecimal(v3q.amountB, v3q.tokenB.decimals) : "") : neededB !== null && TB ? plainDecimal(neededB, TB.decimals) : ""}
                  onChange={(e) => setAmountB(e.target.value)}
                  aria-label={`Amount of ${TB?.symbol ?? b} to deposit`}
                />
                <TokenSelect compact ariaLabel="Second token" value={b} options={options} onChange={setB} />
              </div>
            </div>
            {mode === "v3" && pools.length > 0 && (
              <>
                <div className="prField">
                  <span className="prLabel">Fee tier</span>
                  <Segmented<string> ariaLabel="Fee tier" value={fee} onChange={setFee} options={pools.map((p) => ({ value: String(p.fee), label: `${p.fee / 10_000}%${p.farmPid ? " · farm" : ""}` }))} />
                </div>
                <div className="prField">
                  <span className="prLabel">Price range</span>
                  <Segmented<string> ariaLabel="Price range" value={range} onChange={setRange} options={RANGES.map((r) => ({ value: r.value, label: r.label }))} />
                </div>
              </>
            )}
          </>
        )}
        {busyRead && <Loading text="Reading the pool…" />}
        {(pa.error || pb.error) && <p className="prHint">{pa.error || pb.error}</p>}
        {info && <p className="prHint">{info}</p>}
        {mode === "v2" && <Rows rows={pairRows} />}
        {mode === "v3" && <Rows rows={v3Rows} />}
        {v3q?.warnings.map((w) => (
          <p key={w} className="prHint" role="alert">
            <CircleAlert size={13} /> {w}
          </p>
        ))}
        {shortOf && <ErrorText text={`Not enough ${shortOf.symbol} in this account${shortOf.address || reserve === 0n ? "" : " (it keeps a little BNB for network fees)"}.`} />}
        {v3q && !v3q.enough && <ErrorText text={`Not enough ${v3q.balanceA < (need(v3q.tokenA, v3q.amountA) ?? 0n) ? v3q.tokenA.symbol : v3q.tokenB.symbol} for this position${(!v3q.tokenA.address || !v3q.tokenB.address) && reserve > 0n ? " (BNB keeps a little for network fees)" : ""}.`} />}
        {newPool && <p className="prHint" role="alert"><CircleAlert size={13} /> This pool does not exist yet: your amounts set its starting price.</p>}
        {action.busy && action.busy !== "import" ? (
          <ProgressSteps progress={action.progress} />
        ) : mode === "import" ? (
          <button type="button" className="key primary" onClick={importPool} disabled={!!action.busy || a === b}>
            Find my liquidity
          </button>
        ) : (
          <button type="button" className="key primary" onClick={mode === "v2" ? addV2 : addV3} disabled={!canAdd || !!action.busy}>
            {mode === "v2" ? "Add liquidity" : "Add v3 position"}
          </button>
        )}
        <Cancelled show={action.cancelled} />
        <ErrorText text={action.error} />
        <Notice text={action.notice} hashes={action.hashes} />
        <p className="prHint">
          Liquidity is public at this account&apos;s address. Remove it before moving funds back to your private balance: only the tokens themselves go back through the relay.
        </p>
      </div>
      <LiquidityPositions subWallet={subWallet} wallet={wallet} hidden={hidden} settings={settings} refresh={refresh} overview={overview} overviewError={overviewError} />
    </Card>
  );
}

function LiquidityPositions({ subWallet, wallet, hidden, settings, refresh, overview, overviewError }: { subWallet: number; wallet: PanelProps["wallet"]; hidden: boolean; settings: Settings; refresh: () => Promise<void>; overview: Overview | null; overviewError: string }) {
  const action = useAction(refresh);
  const opts = { slippageBps: settings.slippageBps, deadlineMin: settings.deadlineMin, walletLabel: wallet.label };
  if (overviewError) return <ReadError text={overviewError} onRetry={() => void refresh()} />;
  if (!overview) return <Loading text="Reading your positions…" />;
  const symbol = (t: { address?: string; symbol: string }, wbnbAsBnb = false) => (wbnbAsBnb && t.symbol === "WBNB" ? "BNB" : t.symbol);
  return (
    <div className="prForm">
      <Positions
        title="Your liquidity"
        hidden={hidden}
        empty="No liquidity yet. Add some above, or import a pool you added elsewhere."
        positions={[
          ...overview.lp.map((l) => ({
            id: `lp:${l.pair}`,
            label: `${l.tokenA.symbol}-${l.tokenB.symbol} v2`,
            kind: "other" as const,
            rows: [
              { label: "Pooled", value: `${fmtUnits(l.amountA, l.tokenA.decimals, 6)} ${l.tokenA.symbol} + ${fmtUnits(l.amountB, l.tokenB.decimals, 6)} ${l.tokenB.symbol}` },
              { label: "Pool share", value: `${(l.share * 100).toFixed(l.share < 0.0001 ? 6 : 4)}%` },
              { label: "LP tokens", value: `${fmtUnits(l.lp, 18, 8)} in the wallet${l.staked > 0n ? `, ${fmtUnits(l.staked, 18, 8)} in the farm` : ""}` },
            ],
            valueUsd: l.valueUsd,
          })),
          ...overview.v3.map((v) => ({
            id: `v3:${v.tokenId}`,
            label: `${v.token0.symbol}-${v.token1.symbol} ${v.fee / 10_000}% v3 #${v.tokenId}`,
            kind: "other" as const,
            rows: [
              { label: "Pooled", value: `${fmtUnits(v.amount0, v.token0.decimals, 6)} ${v.token0.symbol} + ${fmtUnits(v.amount1, v.token1.decimals, 6)} ${v.token1.symbol}` },
              { label: "Range", value: `${price(v.priceLower)} – ${price(v.priceUpper)} ${v.token1.symbol} per ${v.token0.symbol}` },
              { label: "Status", value: `${v.inRange ? "In range" : "Out of range: earning nothing"}${v.staked ? ", staked in the farm" : ""}` },
              ...(v.fees0 > 0n || v.fees1 > 0n ? [{ label: "Fees to collect", value: `${fmtUnits(v.fees0, v.token0.decimals, 8)} ${v.token0.symbol} + ${fmtUnits(v.fees1, v.token1.decimals, 8)} ${v.token1.symbol}` }] : []),
            ],
          })),
        ]}
        action={(p) => {
          const busy = !!action.busy;
          if (p.id.startsWith("lp:")) {
            const l = overview.lp.find((x) => `lp:${x.pair}` === p.id)!;
            if (l.lp === 0n) return <span className="prHint">Unstake it from the farm to remove it.</span>;
            const idOf = (t: Token) => (t.id === "WBNB" ? "BNB" : t.id);
            const ida = idOf(l.tokenA);
            const idb = idOf(l.tokenB);
            return [25, 50, 100].map((n) => (
              <button key={n} type="button" className="key sm" disabled={busy} onClick={() => void action.run(`rm:${p.id}`, async (o) => (await adapterOf("pancakeswap")).actions.removeLiquidity(subWallet, { a: ida, b: idb, percent: n, ...opts }, o), (r) => r.detail)} aria-label={`Remove ${n}% of ${symbol(l.tokenA, true)}-${symbol(l.tokenB, true)} liquidity`}>
                Remove {n}%
              </button>
            ));
          }
          const v = overview.v3.find((x) => `v3:${x.tokenId}` === p.id)!;
          const run = (name: string, fn: (o: Parameters<A["collectV3"]>[2]) => Promise<{ detail?: string }>) => void action.run(`${name}:${p.id}`, async (o) => fn(o), (r) => r.detail);
          return (
            <>
              <button type="button" className="key sm" disabled={busy} onClick={() => run("collect", async (o) => (await adapterOf("pancakeswap")).actions.collectV3(subWallet, v.tokenId, o))}>
                Collect fees
              </button>
              {[50, 100].map((n) => (
                <button key={n} type="button" className="key sm" disabled={busy} onClick={() => run("rm", async (o) => (await adapterOf("pancakeswap")).actions.removeV3(subWallet, { tokenId: v.tokenId, percent: n, ...opts }, o))}>
                  Remove {n}%
                </button>
              ))}
            </>
          );
        }}
      />
      {action.busy && <ProgressSteps progress={action.progress} />}
      <Cancelled show={action.cancelled} />
      <ErrorText text={action.error} />
      <Notice text={action.notice} hashes={action.hashes} />
    </div>
  );
}

// ------------------------------------------------------------------ farms

function FarmsCard({ subWallet, hidden, refresh, overview, overviewError }: Common & { overview: Overview | null; overviewError: string }) {
  const action = useAction(refresh);
  if (overviewError) return <Card title="Farms"><ReadError text={overviewError} onRetry={() => void refresh()} /></Card>;
  const run = (name: string, fn: (o: Parameters<A["harvestLp"]>[2]) => Promise<{ detail?: string }>) => void action.run(name, async (o) => fn(o), (r) => r.detail);
  const pcs = () => adapterOf("pancakeswap");
  return (
    <Card title="Farms">
      <div className="prForm">
        {!overview && <Loading text="Reading the farms…" />}
        {overview && (
          <>
            <Positions
              title="v2 farms (stake LP tokens)"
              hidden={hidden}
              empty="No farms."
              positions={overview.farms.map((f) => ({
                id: `farm:${f.pid}`,
                label: `${f.tokenA.symbol}-${f.tokenB.symbol} LP`,
                kind: "staking" as const,
                rows: [
                  { label: "In the wallet", value: `${fmtUnits(f.lp, 18, 8)} LP` },
                  { label: "Staked", value: `${fmtUnits(f.staked, 18, 8)} LP` },
                  { label: "Earned", value: f.pending === 0n ? `0 ${f.reward.symbol}` : `${fmtUnits(f.pending, 18, 8) === "0" ? "a tiny amount of" : fmtUnits(f.pending, 18, 8)} ${f.reward.symbol}` },
                  { label: "Farm emits", value: `${fmtUnits(f.rewardPerDay, 18, 8)} ${f.reward.symbol} a day, shared by all stakers` },
                ],
                note: f.lp === 0n && f.staked === 0n ? `Add ${f.tokenA.symbol}-${f.tokenB.symbol} liquidity (Liquidity, Add v2) to get LP tokens to stake.` : undefined,
              }))}
              action={(p) => {
                const f = overview.farms.find((x) => `farm:${x.pid}` === p.id)!;
                const busy = !!action.busy;
                return (
                  <>
                    <button type="button" className="key sm" disabled={busy || f.lp === 0n} onClick={() => run(`stake:${f.pid}`, async (o) => (await pcs()).actions.stakeLp(subWallet, f.pid, f.lp, o))}>
                      Stake all
                    </button>
                    <button type="button" className="key sm" disabled={busy || f.staked === 0n} onClick={() => run(`harvest:${f.pid}`, async (o) => (await pcs()).actions.harvestLp(subWallet, f.pid, o))}>
                      Harvest
                    </button>
                    <button type="button" className="key sm" disabled={busy || f.staked === 0n} onClick={() => run(`unstake:${f.pid}`, async (o) => (await pcs()).actions.unstakeLp(subWallet, f.pid, f.staked, o))}>
                      Unstake all
                    </button>
                  </>
                );
              }}
            />
            <Positions
              title="v3 farms (stake positions)"
              hidden={hidden}
              empty="No v3 positions in a farmed pool. Add a CAKE-BNB 0.25% position (Liquidity, Add v3) to farm CAKE."
              positions={overview.v3
                .filter((v) => v.farmPid > 0)
                .map((v) => ({
                  id: `v3farm:${v.tokenId}`,
                  label: `${v.token0.symbol}-${v.token1.symbol} ${v.fee / 10_000}% #${v.tokenId}`,
                  kind: "staking" as const,
                  rows: [
                    { label: "Status", value: v.staked ? (v.inRange ? "Staked, earning CAKE" : "Staked, out of range: earning nothing") : "Not staked" },
                    ...(v.staked ? [{ label: "Earned", value: v.pendingCake === 0n ? "0 CAKE" : `${fmtUnits(v.pendingCake, 18, 8) === "0" ? "a tiny amount of" : fmtUnits(v.pendingCake, 18, 8)} CAKE` }] : []),
                  ],
                }))}
              action={(p) => {
                const v = overview.v3.find((x) => `v3farm:${x.tokenId}` === p.id)!;
                const busy = !!action.busy;
                return v.staked ? (
                  <>
                    <button type="button" className="key sm" disabled={busy} onClick={() => run(`h3:${v.tokenId}`, async (o) => (await pcs()).actions.harvestV3(subWallet, v.tokenId, o))}>
                      Harvest
                    </button>
                    <button type="button" className="key sm" disabled={busy} onClick={() => run(`u3:${v.tokenId}`, async (o) => (await pcs()).actions.unstakeV3(subWallet, v.tokenId, o))}>
                      Unstake
                    </button>
                  </>
                ) : (
                  <button type="button" className="key sm" disabled={busy || v.liquidity === 0n} onClick={() => run(`s3:${v.tokenId}`, async (o) => (await pcs()).actions.stakeV3(subWallet, v.tokenId, o))}>
                    Stake
                  </button>
                );
              }}
            />
          </>
        )}
        {action.busy && <ProgressSteps progress={action.progress} />}
        <Cancelled show={action.cancelled} />
        <ErrorText text={action.error} />
        <Notice text={action.notice} hashes={action.hashes} />
        <p className="prHint">
          Testnet farms really pay, but tiny amounts: v2 farms pay the older testnet CAKE (CAKE.old), v3 farms pay CAKE.
          Staking is public at this account&apos;s address. The CAKE pool (Syrup) is not offered: PancakeSwap deprecated it,
          and the testnet one refuses deposits.
        </p>
      </div>
    </Card>
  );
}

// ------------------------------------------------------------------ approvals

function ApprovalsCard({ subWallet, refresh }: Common) {
  const [rows, setRows] = useState<Approval[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setRows(await (await adapterOf("pancakeswap")).actions.approvals(subWallet));
      setError("");
    } catch (e) {
      setError(plain(e));
    }
  }, [subWallet]);
  const action = useAction(async () => {
    await load();
    await refresh();
  });
  useEffect(() => {
    setRows(null);
    void load();
  }, [load]);
  return (
    <Card title="Approvals" extra={<Reload onClick={() => void load()} loading={rows === null} />}>
      <div className="prForm">
        <ReadError text={error} onRetry={() => void load()} />
        {!rows && !error && <Loading text="Reading allowances…" />}
        {rows && rows.length === 0 && <p className="ppEmpty">No allowances left: PancakeSwap can&apos;t move any of this account&apos;s tokens.</p>}
        {rows && rows.length > 0 && (
          <Positions
            title="PancakeSwap may spend"
            hidden={false}
            positions={rows.map((r) => ({
              id: `${r.token.address}:${r.spender}`,
              label: `${r.token.symbol} → ${r.spenderName}`,
              kind: "other" as const,
              rows: [{ label: "Allowance", value: r.unlimited ? "Unlimited" : `${fmtUnits(r.amount, r.token.decimals, 6)} ${r.token.symbol}` }],
            }))}
            action={(p) => {
              const r = rows.find((x) => `${x.token.address}:${x.spender}` === p.id)!;
              return (
                <button type="button" className="key sm" disabled={!!action.busy} onClick={() => void action.run(`revoke:${p.id}`, async (o) => (await adapterOf("pancakeswap")).actions.revoke(subWallet, r.token.address!, r.spender, o), (x) => x.detail)}>
                  Revoke
                </button>
              );
            }}
          />
        )}
        {action.busy && <ProgressSteps progress={action.progress} />}
        <Cancelled show={action.cancelled} />
        <ErrorText text={action.error} />
        <Notice text={action.notice} hashes={action.hashes} />
        <p className="prHint">Swaps here approve the exact amount unless you chose unlimited. The list covers allowances this account gave through SNAP!, and SNAP!&apos;s own tokens for the v2 router.</p>
      </div>
    </Card>
  );
}
