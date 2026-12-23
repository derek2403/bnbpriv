"use client";
// Aster on Aster's testnet, from the selected account: perpetual futures (every order type, TP/SL, isolated
// margin, hedge mode), spot, transfers between perps and spot, deposits from and withdrawals to the account on BNB
// testnet, history, settings and the trading key. Setup is two signatures on one sheet (approve a trading key, claim
// the faucet's free test margin); after that the trading key signs each order, and each user action still asks on
// one confirmation sheet first. Every request goes through snap.protocols. Live: Aster's markets (perps and spot
// prices, funding) name nobody and load direct in Balanced, on their own; the account's Aster account, orders and
// history go through Nym, and a failure there shows in its own card with a Retry while the markets stay on screen.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Eye, LoaderCircle } from "lucide-react";
import { CHAIN_ID, type ProtocolAdapters, type ProtocolPosition } from "@snap/utils/mock";

import { usd } from "../../data";
import { bnbReserveFor } from "../../gas";
import { mask } from "../../privacy";
import TxLink, { useExplorerLinks } from "../../TxLink";
import { useStaleWhileRevalidate } from "../fastOpen";
import { pollEvery } from "../pacing";
import {
  AmountInput,
  Alerts,
  Balances,
  holdingsOf,
  Cancelled,
  Card,
  ErrorText,
  Freshness,
  Loading,
  Notes,
  Notice,
  Positions,
  ProgressSteps,
  ReadError,
  Reload,
  Rows,
  Segmented,
  TokenSelect,
  adapterOf,
  fmtUnits,
  plain,
  useAction,
  type PanelProps,
} from "./shared";

type Aster = ProtocolAdapters["aster"];
type Actions = Aster["actions"];
type Account = Awaited<ReturnType<Actions["account"]>>;
type Market = Awaited<ReturnType<Actions["markets"]>>[number];
type SpotMarket = Awaited<ReturnType<Actions["spotMarkets"]>>[number];
type SpotAccount = Awaited<ReturnType<Actions["spotAccount"]>>;
type Settings = Awaited<ReturnType<Actions["settings"]>>;
type HistoryRow = Awaited<ReturnType<Actions["history"]>>[number];
type HistoryKind = Parameters<Actions["history"]>[1];
type ChainBalance = Awaited<ReturnType<Actions["chainBalances"]>>[number];
type OrderInput = Parameters<Actions["placeOrder"]>[1];
type SpotInput = Parameters<Actions["spotOrder"]>[1];
type Seen = Awaited<ReturnType<Actions["seen"]>>;
type Side = "long" | "short";
type Kind = "market" | "limit" | "stop" | "take-profit" | "trailing";
type Tif = "GTC" | "IOC" | "GTX" | "HIDDEN";
type View = "perps" | "spot" | "funds" | "history" | "settings";
type ActionHook = ReturnType<typeof useAction>;

const LEVERAGES = ["1", "2", "5", "10", "20"];
/** The account and the markets while the panel (an order form) is open; doubled in the extension (pollEvery). */
const POLL_MS = 20_000;
/** While claimed test margin is on its way: read the account this often, and stop waiting after this long. */
const CLAIM_POLL_MS = 5_000;
const CLAIM_WAIT_MS = 120_000;

/**
 * A faucet claim whose margin hasn't shown up yet, per account: Aster answers the claim at once but credits the
 * account 20 to 40 s later. Module-level, so leaving the app and coming back keeps saying so.
 */
const claims = new Map<number, { at: number; before: number }>();
type Claim = { at: number; before: number } | null;
const TIFS: { value: Tif; label: string }[] = [
  { value: "GTC", label: "Until cancelled" },
  { value: "IOC", label: "Now or cancel" },
  { value: "GTX", label: "Post-only" },
  { value: "HIDDEN", label: "Hidden" },
];

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const price = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n >= 100 ? 2 : n >= 1 ? 4 : 6 });
const amountText = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 2 : 6 });
const pct = (f: number, d = 2) => `${(f * 100).toFixed(d)}%`;
const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const when = (ms: number) => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const clean = (s: string) => s.replace(/,/g, "").trim();
const base = (symbol: string) => symbol.replace(/USDT$/, "");
const decimalsOf = (step: string) => {
  const s = step.replace(/0+$/, "");
  const i = s.indexOf(".");
  return i < 0 ? 0 : s.length - i - 1;
};
const plainUnits = (amount: bigint, decimals: number) => {
  const s = (Number(amount) / 10 ** decimals).toFixed(8);
  return s.replace(/0+$/, "").replace(/\.$/, "");
};
const typeWords = (t: string) => t.toLowerCase().replace(/_/g, " ");

export default function AsterPanel({ subWallet, wallet, changed, hidden, app, mode }: PanelProps) {
  const [aster, setAster] = useState<Aster | null>(null);
  const [view, setView] = useState<View>("perps");
  useEffect(() => {
    let live = true;
    void adapterOf("aster").then((a) => live && setAster(a), () => undefined);
    return () => {
      live = false;
    };
  }, []);

  // The account and the markets, each stale-while-revalidate (fastOpen.ts): live, the last read paints at once with an
  // "Updating…" marker. Two reads apart: the markets (public, direct in Balanced) show as soon as they answer, whatever
  // the account's read (through Nym) does.
  const readAccount = useCallback(async () => (await adapterOf("aster")).actions.account(subWallet), [subWallet]);
  const readMarkets = useCallback(async () => (await adapterOf("aster")).actions.markets(), []);
  const r = useStaleWhileRevalidate<Account>("panel", `aster-account:${subWallet}`, readAccount, pollEvery(POLL_MS));
  const mk = useStaleWhileRevalidate<Market[]>("panel", "aster-markets", readMarkets, pollEvery(POLL_MS));
  const account = r.value;
  const markets = mk.value ?? [];
  const { reload, loading, stale, savedAt } = r;
  const reloadMarkets = mk.reload;
  const load = useCallback(async () => {
    await Promise.all([reload(), reloadMarkets()]);
  }, [reload, reloadMarkets]);

  // Test margin claimed but not credited yet: say so (instead of $0 and "Not enough free margin") and read faster.
  const [claim, setClaim] = useState<Claim>(() => claims.get(subWallet) ?? null);
  useEffect(() => setClaim(claims.get(subWallet) ?? null), [subWallet]);
  const endClaim = useCallback(() => {
    claims.delete(subWallet);
    setClaim(null);
  }, [subWallet]);
  useEffect(() => {
    if (!claim) return;
    const t = setInterval(() => {
      if (Date.now() - claim.at > CLAIM_WAIT_MS) endClaim();
      else void reload();
    }, CLAIM_POLL_MS);
    return () => clearInterval(t);
  }, [claim, reload, endClaim]);
  useEffect(() => {
    // Credited once a fresh read shows more free margin than before the claim.
    if (claim && account && !stale && account.at > claim.at && account.availableUsd > claim.before + 1) endClaim();
  }, [claim, account, stale, endClaim]);
  const claimed = useCallback(
    (detail: string | undefined) => {
      // claimMargin says "Got 1,000 test USDT…" when the faucet paid (not when it only approved the key).
      if (!detail?.startsWith("Got ")) return;
      const c = { at: Date.now(), before: account?.availableUsd ?? 0 };
      claims.set(subWallet, c);
      setClaim(c);
    },
    [account, subWallet],
  );

  const action = useAction(async () => {
    await load();
    changed();
  });

  const ready = !!account?.agentApproved && !!aster;

  return (
    <>
      <Card
        title="Aster account"
        extra={
          <>
            <Freshness stale={stale} loading={loading} savedAt={savedAt} />
            <Reload onClick={() => void load()} loading={loading} />
          </>
        }
      >
        <p className="prHint">{aster?.meta.summary ?? "Trade perpetual futures and spot on Aster's testnet from this account"}</p>
        <ReadError text={r.error} onRetry={() => void reload()} loading={loading} />
        {!account && !r.error && <Loading text="Reading this account's Aster account…" />}
        {account &&
          (account.agentApproved ? (
            <Margin account={account} action={action} hidden={hidden} subWallet={subWallet} claim={claim} claimed={claimed} />
          ) : (
            <Setup account={account} action={action} subWallet={subWallet} claimed={claimed} ownFunds={mode !== "main" ? app.ownTestFunds : undefined} />
          ))}
        {/* SNAP!'s tokens in this account, from the shared balance read (Aster takes its own test tokens). */}
        <Balances balances={holdingsOf(wallet)} hidden={hidden} wallet={wallet} />
        <Notes notes={aster?.meta.notes} mainNotes={aster?.meta.mainNotes} mode={mode} />
      </Card>

      {!ready && <MarketPrices markets={markets} error={mk.error} loading={mk.loading} retry={() => void reloadMarkets()} />}

      {ready && (
        <Segmented<View>
          ariaLabel="Aster section"
          value={view}
          onChange={setView}
          options={[
            { value: "perps", label: "Perps" },
            { value: "spot", label: "Spot" },
            { value: "funds", label: "Funds" },
            { value: "history", label: "History" },
            { value: "settings", label: "Settings" },
          ]}
        />
      )}

      {ready && view === "perps" && markets.length > 0 && <Ticket aster={aster!} markets={markets} account={account!} action={action} subWallet={subWallet} hidden={hidden} claim={claim} stale={stale} />}
      {ready && view === "perps" && <Book aster={aster!} account={account!} markets={markets} action={action} subWallet={subWallet} hidden={hidden} />}
      {ready && view === "spot" && <Spot aster={aster!} subWallet={subWallet} hidden={hidden} after={load} changed={changed} />}
      {ready && view === "funds" && <Funds aster={aster!} account={account!} subWallet={subWallet} hidden={hidden} after={load} changed={changed} />}
      {ready && view === "history" && <History aster={aster!} subWallet={subWallet} hidden={hidden} />}
      {ready && view === "settings" && <SettingsCard aster={aster!} account={account!} markets={markets} subWallet={subWallet} after={load} changed={changed} />}

      {account && <WhatAsterSees subWallet={subWallet} refreshKey={account.at} />}
    </>
  );
}

/**
 * Aster's perps markets as anyone sees them (mark price, funding): read on their own (public, direct in Balanced), shown
 * until the account's trading key is ready (then the ticket lists them), so they never wait on the account's read.
 */
function MarketPrices({ markets, error, loading, retry }: { markets: Market[]; error: string; loading: boolean; retry: () => void }) {
  return (
    <Card title="Markets" extra={<Reload onClick={retry} loading={loading} />}>
      {markets.length > 0 ? (
        <Rows rows={markets.map((m) => ({ label: `${m.base}-PERP`, value: `${price(m.markPrice)} · funding ${pct(m.fundingRate, 4)}` }))} />
      ) : error ? null : (
        <Loading text="Reading Aster's markets…" />
      )}
      <ReadError text={markets.length ? "" : error} onRetry={retry} loading={loading} />
    </Card>
  );
}

/** No trading key yet: one sheet approves it and claims the faucet (or only approves, when the faucet is on cooldown). */
function Setup({ account, action, subWallet, claimed, ownFunds }: { account: Account; action: ActionHook; subWallet: number; claimed: (detail?: string) => void; ownFunds?: string }) {
  const cooldown = account.faucet && !account.faucet.usdt && !account.faucet.aster;
  const busy = action.busy !== null;
  const start = () =>
    action.run("setup", async (opts) => (await adapterOf("aster")).actions.claimMargin(subWallet, opts), (r) => {
      claimed(r.detail);
      return r.detail;
    });
  return (
    <div className="prForm">
      {ownFunds && !cooldown && <p className="prHint asterStart">{ownFunds} Adding funds from SNAP! is optional.</p>}
      {account.accountOpen && <p className="prHint">This account already has an Aster account. Approving this device's trading key reconnects it.</p>}
      {cooldown && account.faucet?.nextAt && <p className="prHint">The faucet opens again at {clock(account.faucet.nextAt)}. You can approve the key now.</p>}
      <button type="button" className="prPrimary" onClick={() => void start()} disabled={busy}>
        {action.busy === "setup" ? <LoaderCircle size={15} className="prSpin" /> : null}
        {cooldown ? "Approve trading key" : "Get test margin"}
      </button>
      {action.busy === "setup" && <ProgressSteps progress={action.progress} />}
      <ErrorText text={action.error} />
      <Notice text={action.notice} hashes={action.hashes} />
      <Cancelled show={action.cancelled} />
      <Rows
        rows={[
          { label: "First", value: "Approve a trading key for this account (perps and spot, no withdrawals)" },
          { label: "Then", value: "Turn on Aster Chain account privacy (balances and positions off its public explorer)" },
          { label: "Last", value: "Claim 1,000 free test USDT and 1,000 test ASTER from Aster's faucet" },
          { label: "Cost", value: "No gas: all are signatures, on one confirmation sheet" },
        ]}
      />
    </div>
  );
}

/** The account summary: equity, free margin, margin ratio, balances, modes, faucet. */
function Margin({ account, action, hidden, subWallet, claim: arriving, claimed }: { account: Account; action: ActionHook; hidden: boolean; subWallet: number; claim: Claim; claimed: (detail?: string) => void }) {
  const f = account.faucet;
  // Aster still offers the faucet until the claim is credited: no second claim meanwhile.
  const claimable = !arriving && !!f && f.enabled && (f.usdt > 0 || f.aster > 0);
  const pnl = account.positions.reduce((s, p) => s + p.pnl, 0);
  const s = account.summary;
  const claim = () =>
    action.run("claim", async (opts) => (await adapterOf("aster")).actions.claimMargin(subWallet, opts), (r) => {
      claimed(r.detail);
      return r.detail;
    });
  const alerts = [
    ...account.positions.filter((p) => p.liquidationPrice && Math.abs(p.markPrice - p.liquidationPrice) / p.markPrice < 0.05).map((p) => `${p.symbol} ${p.side} is within 5% of liquidation`),
    ...(s && s.marginRatio >= 0.8 ? [`Margin ratio ${pct(s.marginRatio, 1)}: at 100% Aster liquidates. Add margin or reduce positions`] : []),
  ];
  return (
    <>
      <Alerts alerts={alerts} />
      <Rows
        rows={[
          ...(s
            ? [
                { label: "Equity", value: arriving && s.equity < 1 ? "Arriving…" : mask(hidden, usd(s.equity)) },
                { label: "Margin ratio", value: mask(hidden, `${pct(s.marginRatio)} (liquidation at 100%)`) },
              ]
            : []),
          { label: "Free for new orders", value: arriving ? "Arriving…" : mask(hidden, usd(account.availableUsd)) },
          ...(account.positions.length ? [{ label: "Open profit and loss", value: mask(hidden, `${pnl >= 0 ? "+" : "−"}${usd(Math.abs(pnl))}`) }] : []),
          ...account.balances.map((b) => ({ label: `${b.asset} at Aster (test)`, value: mask(hidden, amountText(b.balance)) })),
          { label: "Mode", value: `${account.hedgeMode ? "Hedge" : "One-way"} · ${account.multiAssets === false ? "single-asset" : "multi-assets"} margin` },
          { label: "Trading key", value: short(account.agent) },
        ]}
      />
      {arriving && (
        <p className="prHint asterArriving" role="status">
          <LoaderCircle size={13} className="prSpin" aria-hidden /> Claiming test margin, arrives in about 30 s.
        </p>
      )}
      <div className="prForm">
        {claimable ? (
          <button type="button" className="prGhost" onClick={() => void claim()} disabled={action.busy !== null}>
            {action.busy === "claim" ? <LoaderCircle size={15} className="prSpin" /> : null}
            Claim {f!.usdt.toLocaleString("en-US")} test USDT
          </button>
        ) : (
          !arriving && f?.nextAt && <p className="prHint">Next faucet claim at {clock(f.nextAt)}.</p>
        )}
        {action.busy === "claim" && <ProgressSteps progress={action.progress} />}
      </div>
    </>
  );
}

/** The order ticket: every order type, time in force, reduce-only, close-all, attached take-profit and stop-loss. */
function Ticket({ aster, markets, account, action, subWallet, hidden, claim, stale }: { aster: Aster; markets: Market[]; account: Account; action: ActionHook; subWallet: number; hidden: boolean; claim: Claim; stale: boolean }) {
  const [symbol, setSymbol] = useState(() => markets.find((m) => m.symbol === "ETHUSDT")?.symbol ?? markets[0]!.symbol);
  const [side, setSide] = useState<Side>("long");
  const [kind, setKind] = useState<Kind>("market");
  const [fillAt, setFillAt] = useState<"market" | "limit">("market");
  const [value, setValue] = useState("20");
  const [limit, setLimit] = useState("");
  const [trigger, setTrigger] = useState("");
  const [source, setSource] = useState<"mark" | "last">("mark");
  const [callback, setCallback] = useState("1");
  const [activation, setActivation] = useState("");
  const [tif, setTif] = useState<Tif>("GTC");
  const [reduceOnly, setReduceOnly] = useState(false);
  const [closeAll, setCloseAll] = useState(false);
  const [exits, setExits] = useState(false);
  const [tp, setTp] = useState("");
  const [sl, setSl] = useState("");
  const m = markets.find((x) => x.symbol === symbol) ?? markets[0]!;
  const current = account.symbols?.[m.symbol]?.leverage;
  const [leverage, setLeverage] = useState(() => String(current && LEVERAGES.includes(String(current)) ? current : 5));
  const [fees, setFees] = useState<{ taker: number; maker: number; maxLeverage: number } | null>(null);
  const position = account.positions.find((p) => p.symbol === m.symbol);

  useEffect(() => {
    let live = true;
    void aster.actions.fees(subWallet, m.symbol).then((f) => live && setFees(f), () => live && setFees(null));
    return () => {
      live = false;
    };
  }, [aster, subWallet, m.symbol]);

  // Fresh prices near the mark whenever the market or type changes.
  useEffect(() => {
    const d = decimalsOf(m.tickSize);
    const up = (k: number) => (m.markPrice * k).toFixed(d);
    const buy = side === "long";
    if (kind === "limit") setLimit(up(buy ? 0.995 : 1.005));
    if (kind === "stop") {
      setTrigger(up(buy ? 1.01 : 0.99));
      setLimit(up(buy ? 1.012 : 0.988));
    }
    if (kind === "take-profit") {
      setTrigger(up(buy ? 0.99 : 1.01));
      setLimit(up(buy ? 0.988 : 1.012));
    }
    if (exits) {
      setTp(up(buy ? 1.05 : 0.95));
      setSl(up(buy ? 0.95 : 1.05));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, kind, side, exits]);

  const type: OrderInput["type"] =
    kind === "stop" ? (fillAt === "limit" ? "stop-limit" : "stop-market") : kind === "take-profit" ? (fillAt === "limit" ? "take-profit-limit" : "take-profit-market") : kind === "trailing" ? "trailing-stop" : kind;
  const canCloseAll = type === "stop-market" || type === "take-profit-market";
  const closing = reduceOnly || (canCloseAll && closeAll);
  const hasLimit = type === "limit" || type === "stop-limit" || type === "take-profit-limit";

  const input: OrderInput = useMemo(
    () => ({
      symbol: m.symbol,
      side,
      type,
      ...(canCloseAll && closeAll ? { closePosition: true } : { usd: Number(clean(value)) }),
      ...(hasLimit ? { price: clean(limit), timeInForce: type === "limit" ? tif : "GTC" } : {}),
      ...(type.startsWith("stop") || type.startsWith("take-profit") ? { stopPrice: clean(trigger), trigger: source } : {}),
      ...(type === "trailing-stop" ? { callbackRate: Number(clean(callback)), ...(clean(activation) ? { activationPrice: clean(activation) } : {}) } : {}),
      ...(reduceOnly && !(canCloseAll && closeAll) ? { reduceOnly: true } : {}),
      ...(!closing && exits ? { ...(clean(tp) ? { takeProfit: clean(tp) } : {}), ...(clean(sl) ? { stopLoss: clean(sl) } : {}) } : {}),
      ...(!closing && Number(leverage) !== current ? { leverage: Number(leverage) } : {}),
    }),
    [m.symbol, side, type, canCloseAll, closeAll, value, hasLimit, limit, tif, trigger, source, callback, activation, reduceOnly, closing, exits, tp, sl, leverage, current],
  );

  const check = useMemo(() => {
    try {
      const plan = aster.actions.checkOrder(m, input, account.hedgeMode);
      const lev = Number(leverage) || 1;
      if (fees && lev > fees.maxLeverage) return { error: `${m.base} allows at most ${fees.maxLeverage}x` };
      const margin = plan.notional / lev;
      if (!closing && margin > account.availableUsd) {
        if (claim) return { error: "Your test margin is on its way (about 30 s). The order can go once it arrives." };
        return { error: "Not enough free margin. Claim more test USDT or lower the size." };
      }
      // Prices and margin shown from the saved copy: wait for the fresh read before sending.
      if (stale) return { error: "Waiting for fresh prices and margin…" };
      return { plan, margin };
    } catch (e) {
      return { error: plain(e) };
    }
  }, [aster, m, input, account.hedgeMode, account.availableUsd, leverage, fees, closing, claim, stale]);

  const busy = action.busy !== null;
  const submit = () => {
    if (!("plan" in check)) return;
    void action.run("order", async (opts) => aster.actions.placeOrder(subWallet, input, opts), (r) => r.detail);
  };

  return (
    <Card title="New order">
      <div className="prForm">
        <TokenSelect ariaLabel="Market" value={m.symbol} onChange={setSymbol} options={markets.map((x) => ({ value: x.symbol, label: `${x.base}-PERP`, hint: price(x.markPrice) }))} />
        <Rows
          rows={[
            { label: "Mark price", value: `${price(m.markPrice)} (testnet)` },
            { label: "Funding", value: `${(m.fundingRate * 100).toFixed(4)}% per 8 h` },
            ...(position ? [{ label: "Your position", value: mask(hidden, `${position.side} ${position.size} ${m.base}`) }] : []),
          ]}
        />
        <Segmented<Side> ariaLabel="Side" value={side} onChange={setSide} disabled={busy} options={[{ value: "long", label: "Long" }, { value: "short", label: "Short" }]} />
        <Segmented<Kind>
          ariaLabel="Order type"
          value={kind}
          onChange={setKind}
          disabled={busy}
          options={[
            { value: "market", label: "Market" },
            { value: "limit", label: "Limit" },
            { value: "stop", label: "Stop" },
            { value: "take-profit", label: "Take profit" },
            { value: "trailing", label: "Trailing" },
          ]}
        />
        {(kind === "stop" || kind === "take-profit") && (
          <>
            <Segmented<"market" | "limit"> ariaLabel="When it triggers" value={fillAt} onChange={setFillAt} disabled={busy} options={[{ value: "market", label: "Then market" }, { value: "limit", label: "Then limit" }]} />
            <AmountInput label="Trigger price" symbol="USDT" value={trigger} onChange={setTrigger} disabled={busy} />
            <Segmented<"mark" | "last"> ariaLabel="Trigger on" value={source} onChange={setSource} disabled={busy} options={[{ value: "mark", label: "Mark price" }, { value: "last", label: "Last price" }]} />
          </>
        )}
        {kind === "trailing" && (
          <>
            <AmountInput label="Trailing distance" symbol="%" value={callback} onChange={setCallback} disabled={busy} />
            <AmountInput label="Start at price (optional)" symbol="USDT" value={activation} onChange={setActivation} disabled={busy} />
          </>
        )}
        {!(canCloseAll && closeAll) && <AmountInput label="Order value" symbol="USDT" value={value} onChange={setValue} disabled={busy} balance={`Free ${mask(hidden, usd(account.availableUsd))}`} />}
        {hasLimit && <AmountInput label="Limit price" symbol="USDT" value={limit} onChange={setLimit} disabled={busy} />}
        {type === "limit" && <Segmented<Tif> ariaLabel="Time in force" value={tif} onChange={setTif} disabled={busy} options={TIFS} />}
        {!closing && (
          <Segmented<string>
            ariaLabel="Leverage"
            value={leverage}
            onChange={setLeverage}
            disabled={busy}
            options={[...new Set([...LEVERAGES, ...(current ? [String(current)] : [])])].sort((a, b) => Number(a) - Number(b)).map((l) => ({ value: l, label: `${l}x` }))}
          />
        )}
        <label className="prHint">
          <input type="checkbox" checked={reduceOnly} onChange={(e) => setReduceOnly(e.target.checked)} disabled={busy || (canCloseAll && closeAll)} /> Reduce only (it can only shrink a position)
        </label>
        {canCloseAll && (
          <label className="prHint">
            <input type="checkbox" checked={closeAll} onChange={(e) => setCloseAll(e.target.checked)} disabled={busy} /> Close the whole position when it triggers
          </label>
        )}
        {!closing && (
          <label className="prHint">
            <input type="checkbox" checked={exits} onChange={(e) => setExits(e.target.checked)} disabled={busy} /> Add take-profit and stop-loss
          </label>
        )}
        {!closing && exits && (
          <>
            <AmountInput label="Take profit at" symbol="USDT" value={tp} onChange={setTp} disabled={busy} />
            <AmountInput label="Stop loss at" symbol="USDT" value={sl} onChange={setSl} disabled={busy} />
          </>
        )}
        {"plan" in check && check.plan ? (
          <Rows
            rows={[
              { label: "Size", value: check.plan.closeAll ? "The whole position" : `${check.plan.qty} ${m.base}` },
              { label: "Price", value: hasLimit ? `Limit ${price(check.plan.price)}` : type === "market" ? `Market, about ${price(check.plan.price)}` : `Market, when it triggers near ${price(check.plan.price)}` },
              ...(!closing ? [{ label: "Margin", value: mask(hidden, usd(check.margin!)) }] : []),
              ...(fees ? [{ label: "Trading fee", value: `${pct(fees.taker, 3)} taker, ${pct(fees.maker, 3)} maker (paid from test margin)` }] : []),
              ...check.plan.exits.map((e) => ({ label: e.label.split(" at ")[0]!, value: `${e.label.split(" at ")[1]}, closes the whole position` })),
              { label: "Network fee", value: "None: the trading key signs, nothing goes on BNB Chain" },
            ]}
          />
        ) : (
          <p className="prHint">{"error" in check ? check.error : ""}</p>
        )}
        <button type="button" className="prPrimary" onClick={submit} disabled={busy || !("plan" in check)}>
          {action.busy === "order" ? <LoaderCircle size={15} className="prSpin" /> : null}
          {side === "long" ? "Long" : "Short"} {m.base}
        </button>
        {action.busy === "order" && <ProgressSteps progress={action.progress} />}
        <ErrorText text={action.busy === null ? action.error : ""} />
        <Notice text={action.notice} hashes={action.hashes} />
        <Cancelled show={action.cancelled} />
      </div>
    </Card>
  );
}

/** Positions and open orders as the shared Positions list shows them. */
function bookRows(a: Account): ProtocolPosition[] {
  return [
    ...a.positions.map((p): ProtocolPosition => ({
      id: `${p.symbol}:${p.side}`,
      label: `${base(p.symbol)}-PERP ${p.side}`,
      kind: "perp",
      rows: [
        { label: "Size", value: `${p.size} ${base(p.symbol)}` },
        { label: "Entry", value: price(p.entryPrice) },
        { label: "Mark", value: price(p.markPrice) },
        { label: "Leverage", value: `${p.leverage}x ${p.marginType}` },
        ...(p.marginType === "isolated" ? [{ label: "Position margin", value: usd(p.isolatedMargin) }] : []),
        { label: "Liquidation", value: p.liquidationPrice ? price(p.liquidationPrice) : "None at this margin" },
      ],
      valueUsd: p.notional,
      pnlUsd: p.pnl,
      risk: p.liquidationPrice ? Math.min(1, Math.max(0, 1 - Math.abs(p.markPrice - p.liquidationPrice) / p.markPrice)) : 0,
    })),
    ...a.orders.map((o): ProtocolPosition => ({
      id: `order:${o.orderId}`,
      label: `${base(o.symbol)}-PERP ${o.side} ${typeWords(o.type)}`,
      kind: "order",
      rows: [
        { label: "Size", value: o.closePosition ? "Whole position" : `${o.quantity} ${base(o.symbol)}${o.filled ? ` (${o.filled} filled)` : ""}` },
        ...(o.price ? [{ label: "Price", value: price(o.price) }] : []),
        ...(o.stopPrice ? [{ label: "Trigger", value: price(o.stopPrice) }] : []),
        ...(o.callbackRate ? [{ label: "Trailing", value: `${o.callbackRate}%${o.activationPrice ? ` from ${price(o.activationPrice)}` : ""}` }] : []),
        ...(o.timeInForce === "HIDDEN" ? [{ label: "Hidden", value: "Off the public order book" }] : o.timeInForce === "GTX" ? [{ label: "Post-only", value: "Yes" }] : []),
        ...(o.reduceOnly && !o.closePosition ? [{ label: "Reduce only", value: "Yes" }] : []),
      ],
      valueUsd: o.price * o.quantity || null,
    })),
  ];
}

/** Positions and open orders, with Close, margin for isolated positions, Change for limit orders, Cancel and Cancel all. */
function Book({ aster, account, markets, action, subWallet, hidden }: { aster: Aster; account: Account; markets: Market[]; action: ActionHook; subWallet: number; hidden: boolean }) {
  const rows = useMemo(() => bookRows(account), [account]);
  const [editing, setEditing] = useState<string | null>(null);
  const [editPrice, setEditPrice] = useState("");
  const [editSize, setEditSize] = useState("");
  const [marginFor, setMarginFor] = useState<string | null>(null);
  const [marginAmount, setMarginAmount] = useState("5");
  const busy = action.busy !== null;
  const run = (name: string, fn: (opts: Parameters<Actions["cancelOrder"]>[3]) => ReturnType<Actions["cancelOrder"]>) => action.run(name, async (opts) => fn(opts), (r) => r.detail);
  const symbolsWithOrders = [...new Set(account.orders.map((o) => o.symbol))];

  const button = (p: ProtocolPosition) => {
    if (p.kind === "perp") {
      const symbol = p.id.split(":")[0]!;
      const pos = account.positions.find((x) => `${x.symbol}:${x.side}` === p.id);
      return (
        <>
          <button type="button" className="prGhost" onClick={() => void run(`close:${p.id}`, (o) => aster.actions.closePosition(subWallet, p.id, o))} disabled={busy}>
            {action.busy === `close:${p.id}` ? <LoaderCircle size={14} className="prSpin" /> : null} Close at market
          </button>
          {pos?.marginType === "isolated" && (
            <button type="button" className="prGhost" onClick={() => setMarginFor(marginFor === p.id ? null : p.id)} disabled={busy}>
              Position margin
            </button>
          )}
          {marginFor === p.id && pos && (
            <div className="prForm">
              <AmountInput label="Amount" symbol="USDT" value={marginAmount} onChange={setMarginAmount} disabled={busy} ariaLabel={`Margin amount for ${symbol}`} />
              <button type="button" className="prGhost" disabled={busy} onClick={() => void run(`margin:${p.id}`, (o) => aster.actions.adjustMargin(subWallet, symbol, clean(marginAmount), "add", pos.side, o))}>
                Add
              </button>
              <button type="button" className="prGhost" disabled={busy} onClick={() => void run(`margin:${p.id}`, (o) => aster.actions.adjustMargin(subWallet, symbol, clean(marginAmount), "remove", pos.side, o))}>
                Remove
              </button>
            </div>
          )}
        </>
      );
    }
    if (p.kind === "order") {
      const id = p.id.replace(/^order:/, "");
      const o = account.orders.find((x) => x.orderId === id);
      if (!o) return null;
      const m = markets.find((x) => x.symbol === o.symbol);
      return (
        <>
          <button type="button" className="prGhost" onClick={() => void run(`cancel:${id}`, (opts) => aster.actions.cancelOrder(subWallet, o.symbol, id, opts))} disabled={busy}>
            {action.busy === `cancel:${id}` ? <LoaderCircle size={14} className="prSpin" /> : null} Cancel
          </button>
          {o.type === "LIMIT" && (
            <button
              type="button"
              className="prGhost"
              disabled={busy}
              onClick={() => {
                setEditing(editing === id ? null : id);
                setEditPrice(m ? o.price.toFixed(decimalsOf(m.tickSize)) : String(o.price));
                setEditSize(String(o.quantity));
              }}
            >
              Change
            </button>
          )}
          {editing === id && (
            <div className="prForm">
              <AmountInput label="New price" symbol="USDT" value={editPrice} onChange={setEditPrice} disabled={busy} ariaLabel={`New price for order ${id}`} />
              <AmountInput label="New size" symbol={base(o.symbol)} value={editSize} onChange={setEditSize} disabled={busy} ariaLabel={`New size for order ${id}`} />
              <button type="button" className="prGhost" disabled={busy} onClick={() => void run(`edit:${id}`, (opts) => aster.actions.modifyOrder(subWallet, o.symbol, id, { price: clean(editPrice), quantity: clean(editSize) }, opts)).then(() => setEditing(null))}>
                Save
              </button>
            </div>
          )}
        </>
      );
    }
    return null;
  };
  return (
    <Card title="Positions and orders">
      <Positions positions={rows} hidden={hidden} empty="No positions or open orders." title="On Aster" action={button} />
      {symbolsWithOrders.length > 0 && (
        <div className="prForm">
          {symbolsWithOrders.map((s) => (
            <button key={s} type="button" className="prGhost" onClick={() => void run(`cancelAll:${s}`, (o) => aster.actions.cancelAll(subWallet, s, o))} disabled={busy}>
              {action.busy === `cancelAll:${s}` ? <LoaderCircle size={14} className="prSpin" /> : null} Cancel all {base(s)} orders
            </button>
          ))}
        </div>
      )}
      {action.busy && /^(close|cancel|cancelAll|edit|margin):/.test(action.busy) ? <ProgressSteps progress={action.progress} /> : null}
    </Card>
  );
}

/** Spot on Aster: balances in the spot account, a ticket, open orders. */
function Spot({ aster, subWallet, hidden, after, changed }: { aster: Aster; subWallet: number; hidden: boolean; after: () => Promise<void>; changed: () => void }) {
  const [markets, setMarkets] = useState<SpotMarket[]>([]);
  const [acct, setAcct] = useState<SpotAccount | null>(null);
  const [error, setError] = useState("");
  const [marketsError, setMarketsError] = useState("");
  const [symbol, setSymbol] = useState("ASTERUSDT");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [kind, setKind] = useState<"market" | "limit" | "stop" | "take-profit">("market");
  const [fillAt, setFillAt] = useState<"market" | "limit">("market");
  const [amount, setAmount] = useState("6");
  const [limit, setLimit] = useState("");
  const [trigger, setTrigger] = useState("");
  const [tif, setTif] = useState<Tif>("GTC");
  // The prices (public, direct in Balanced) and the account's spot account (through Nym), each on its own.
  const load = useCallback(async () => {
    await Promise.all([
      aster.actions.spotMarkets().then(
        (m) => (setMarkets(m), setMarketsError("")),
        (e) => setMarketsError(plain(e)),
      ),
      aster.actions.spotAccount(subWallet).then(
        (a) => (setAcct(a), setError("")),
        (e) => setError(plain(e)),
      ),
    ]);
  }, [aster, subWallet]);
  useEffect(() => {
    void load();
  }, [load]);
  const action = useAction(async () => {
    await Promise.all([load(), after()]);
    changed();
  });
  const m = markets.find((x) => x.symbol === symbol) ?? markets[0];
  useEffect(() => {
    if (!m) return;
    const d = decimalsOf(m.tickSize);
    const buy = side === "buy";
    if (kind === "limit") setLimit((m.price * (buy ? 0.99 : 1.01)).toFixed(d));
    if (kind === "stop") {
      setTrigger((m.price * (buy ? 1.02 : 0.98)).toFixed(d));
      setLimit((m.price * (buy ? 1.025 : 0.975)).toFixed(d));
    }
    if (kind === "take-profit") {
      setTrigger((m.price * (buy ? 0.98 : 1.02)).toFixed(d));
      setLimit((m.price * (buy ? 0.979 : 1.021)).toFixed(d));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, kind, side, m?.symbol]);

  const type: SpotInput["type"] = kind === "stop" ? (fillAt === "limit" ? "stop-limit" : "stop-market") : kind === "take-profit" ? (fillAt === "limit" ? "take-profit-limit" : "take-profit-market") : kind;
  const hasLimit = type === "limit" || type === "stop-limit" || type === "take-profit-limit";
  const quoteBuy = side === "buy" && type === "market";
  const input: SpotInput | null = m
    ? {
        symbol: m.symbol,
        side,
        type,
        ...(quoteBuy ? { quote: clean(amount) } : { quantity: clean(amount) }),
        ...(hasLimit ? { price: clean(limit), timeInForce: type === "limit" ? tif : "GTC" } : {}),
        ...(kind === "stop" || kind === "take-profit" ? { stopPrice: clean(trigger) } : {}),
      }
    : null;
  const check = useMemo(() => {
    if (!m || !input) return { error: "" };
    try {
      return { plan: aster.actions.checkSpotOrder(m, input) };
    } catch (e) {
      return { error: plain(e) };
    }
  }, [aster, m, input]);
  const free = (asset: string) => acct?.balances.find((b) => b.asset === asset)?.free ?? 0;
  const busy = action.busy !== null;

  const prices = markets.length > 0 && <Rows rows={markets.map((x) => ({ label: `${x.base}/USDT`, value: `${price(x.price)} · ${x.change24h >= 0 ? "+" : ""}${(x.change24h * 100).toFixed(2)}% today` }))} />;
  if (!acct || !m) {
    return (
      <Card title="Spot" extra={<Reload onClick={() => void load()} />}>
        {prices}
        <ReadError text={!m ? marketsError : ""} onRetry={() => void load()} />
        <ReadError text={error} onRetry={() => void load()} />
        {((!acct && !error) || (!m && !marketsError)) && <Loading text="Reading Aster spot…" />}
      </Card>
    );
  }
  if (!acct.enabled) {
    return (
      <Card title="Spot">
        <p className="prHint">This account's trading key was approved for perps only. One signature lets it trade spot too (it still can't withdraw).</p>
        <button type="button" className="prPrimary" disabled={busy} onClick={() => void action.run("enable", (opts) => aster.actions.enableSpot(subWallet, opts), (r) => r.detail)}>
          {action.busy === "enable" ? <LoaderCircle size={15} className="prSpin" /> : null} Enable spot
        </button>
        <ErrorText text={action.error} />
        <Cancelled show={action.cancelled} />
      </Card>
    );
  }
  return (
    <>
      <Card title="Spot" extra={<Reload onClick={() => void load()} />}>
        <ReadError text={error} onRetry={() => void load()} />
        <div className="prForm">
          <p className="prHint">Spot trades from this account's Aster spot account. Move test USDT or ASTER into it under Funds.</p>
          <Rows rows={acct.balances.length ? acct.balances.map((b) => ({ label: `${b.asset} in spot (test)`, value: mask(hidden, `${amountText(b.free)}${b.locked ? ` (+${amountText(b.locked)} in orders)` : ""}`) })) : [{ label: "Spot account", value: "Empty" }]} />
          <TokenSelect ariaLabel="Spot market" value={m.symbol} onChange={setSymbol} options={markets.map((x) => ({ value: x.symbol, label: `${x.base}/USDT`, hint: price(x.price) }))} />
          <Rows rows={[{ label: "Last price", value: `${price(m.price)} (testnet)` }, { label: "24 h", value: pct(m.change24h) }]} />
          <Segmented<"buy" | "sell"> ariaLabel="Spot side" value={side} onChange={setSide} disabled={busy} options={[{ value: "buy", label: "Buy" }, { value: "sell", label: "Sell" }]} />
          <Segmented<typeof kind> ariaLabel="Spot order type" value={kind} onChange={setKind} disabled={busy} options={[{ value: "market", label: "Market" }, { value: "limit", label: "Limit" }, { value: "stop", label: "Stop" }, { value: "take-profit", label: "Take profit" }]} />
          {(kind === "stop" || kind === "take-profit") && (
            <>
              <Segmented<"market" | "limit"> ariaLabel="Spot fill when it triggers" value={fillAt} onChange={setFillAt} disabled={busy} options={[{ value: "market", label: "Then market" }, { value: "limit", label: "Then limit" }]} />
              <AmountInput label="Trigger price" symbol="USDT" value={trigger} onChange={setTrigger} disabled={busy} ariaLabel="Spot trigger price" />
            </>
          )}
          <AmountInput
            label={quoteBuy ? "Spend" : "Amount"}
            symbol={quoteBuy ? "USDT" : m.base}
            value={amount}
            onChange={setAmount}
            disabled={busy}
            balance={`Free ${mask(hidden, amountText(free(side === "buy" ? "USDT" : m.base)))} ${side === "buy" ? "USDT" : m.base}`}
            ariaLabel={quoteBuy ? "Spot USDT to spend" : `Spot amount of ${m.base}`}
          />
          {hasLimit && <AmountInput label="Limit price" symbol="USDT" value={limit} onChange={setLimit} disabled={busy} ariaLabel="Spot limit price" />}
          {type === "limit" && <Segmented<Tif> ariaLabel="Spot time in force" value={tif} onChange={setTif} disabled={busy} options={TIFS} />}
          {"plan" in check && check.plan ? (
            <Rows rows={[{ label: "Value", value: mask(hidden, usd(check.plan.notional)) }, { label: "Network fee", value: "None: the trading key signs" }]} />
          ) : (
            <p className="prHint">{"error" in check ? check.error : ""}</p>
          )}
          <button type="button" className="prPrimary" disabled={busy || !("plan" in check)} onClick={() => input && void action.run("spot", (opts) => aster.actions.spotOrder(subWallet, input, opts), (r) => r.detail)}>
            {action.busy === "spot" ? <LoaderCircle size={15} className="prSpin" /> : null}
            {side === "buy" ? "Buy" : "Sell"} {m.base} on spot
          </button>
          {action.busy === "spot" && <ProgressSteps progress={action.progress} />}
          <ErrorText text={action.error} />
          <Notice text={action.notice} hashes={action.hashes} />
          <Cancelled show={action.cancelled} />
        </div>
      </Card>
      <Card title="Spot orders">
        <Positions
          hidden={hidden}
          title="Open"
          empty="No open spot orders."
          positions={acct.orders.map((o) => ({
            id: o.orderId,
            label: `${base(o.symbol)}/USDT ${o.side === "long" ? "buy" : "sell"} ${typeWords(o.type)}`,
            kind: "order",
            rows: [{ label: "Amount", value: `${o.quantity} ${base(o.symbol)}` }, ...(o.price ? [{ label: "Price", value: price(o.price) }] : []), ...(o.stopPrice ? [{ label: "Trigger", value: price(o.stopPrice) }] : [])],
            valueUsd: o.price * o.quantity || null,
          }))}
          action={(p) => (
            <button type="button" className="prGhost" disabled={busy} onClick={() => void action.run(`spotCancel:${p.id}`, (opts) => aster.actions.spotCancel(subWallet, acct.orders.find((o) => o.orderId === p.id)!.symbol, p.id, opts), (r) => r.detail)}>
              {action.busy === `spotCancel:${p.id}` ? <LoaderCircle size={14} className="prSpin" /> : null} Cancel
            </button>
          )}
        />
      </Card>
    </>
  );
}

/** Moving funds: perps and spot at Aster, deposits from the account, withdrawals back to it. */
function Funds({ aster, account, subWallet, hidden, after, changed }: { aster: Aster; account: Account; subWallet: number; hidden: boolean; after: () => Promise<void>; changed: () => void }) {
  const [chain, setChain] = useState<ChainBalance[] | null>(null);
  const [spot, setSpot] = useState<SpotAccount | null>(null);
  const [wInfo, setWInfo] = useState<Awaited<ReturnType<Actions["withdrawInfo"]>> | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      const [c, s, w] = await Promise.all([aster.actions.chainBalances(subWallet), aster.actions.spotAccount(subWallet).catch(() => null), aster.actions.withdrawInfo(subWallet).catch(() => ({ assets: [] }))]);
      setChain(c);
      setSpot(s);
      setWInfo(w);
      setError("");
    } catch (e) {
      setError(plain(e));
    }
  }, [aster, subWallet]);
  useEffect(() => {
    void load();
  }, [load]);
  const action = useAction(async () => {
    await Promise.all([load(), after()]);
    changed();
  });
  const busy = action.busy !== null;

  // Transfer
  const [tDir, setTDir] = useState<"spot" | "perp">("spot");
  const perpAssets = account.balances.filter((b) => b.balance > 0).map((b) => b.asset);
  const spotAssets = (spot?.balances ?? []).filter((b) => b.free > 0).map((b) => b.asset);
  const tAssets = tDir === "spot" ? perpAssets : spotAssets;
  const [tAsset, setTAsset] = useState("USDT");
  const [tAmount, setTAmount] = useState("10");
  const tMax = tDir === "spot" ? account.balances.find((b) => b.asset === tAsset)?.balance : spot?.balances.find((b) => b.asset === tAsset)?.free;

  // Deposit
  const [dAsset, setDAsset] = useState("USDT");
  const [dAmount, setDAmount] = useState("");
  const dToken = chain?.find((c) => c.asset === dAsset);
  // Depositing BNB itself: keep some for the fee only when this account's BNB pays it (gas.ts bnbReserveFor).
  const dKeep = bnbReserveFor(subWallet, 3_000_000_000_000_000n);
  const dMax = dToken ? (dAsset === "BNB" ? (dToken.amount > dKeep ? dToken.amount - dKeep : 0n) : dToken.amount) : 0n;

  // Withdraw
  const [wAsset, setWAsset] = useState("USDT");
  const [wAmount, setWAmount] = useState("");
  const w = wInfo?.assets.find((a) => a.asset === wAsset);

  if (error) return <Card title="Funds"><ReadError text={error} onRetry={() => void load()} /></Card>;
  return (
    <>
      <Card title="Move between perps and spot" extra={<Reload onClick={() => void load()} />}>
        <div className="prForm">
          <Segmented<"spot" | "perp"> ariaLabel="Transfer direction" value={tDir} onChange={setTDir} disabled={busy} options={[{ value: "spot", label: "Perps → Spot" }, { value: "perp", label: "Spot → Perps" }]} />
          {tAssets.length ? (
            <>
              <AmountInput
                label="Amount"
                value={tAmount}
                onChange={setTAmount}
                disabled={busy}
                max={tMax !== undefined ? String(Math.floor(tMax * 1e6) / 1e6) : undefined}
                balance={tMax !== undefined ? `Holds ${mask(hidden, amountText(tMax))}` : undefined}
                token={<TokenSelect compact ariaLabel="Transfer asset" value={tAssets.includes(tAsset) ? tAsset : tAssets[0]!} onChange={setTAsset} options={tAssets.map((a) => ({ value: a, label: a }))} />}
                ariaLabel="Transfer amount"
              />
              <button type="button" className="prGhost" disabled={busy} onClick={() => void action.run("transfer", (opts) => aster.actions.transfer(subWallet, tAssets.includes(tAsset) ? tAsset : tAssets[0]!, clean(tAmount), tDir, opts), (r) => r.detail)}>
                {action.busy === "transfer" ? <LoaderCircle size={14} className="prSpin" /> : null} Move
              </button>
            </>
          ) : (
            <p className="prHint">Nothing to move {tDir === "spot" ? "from perps" : "from spot"}.</p>
          )}
          <p className="prHint">Off-chain at Aster: no gas, nothing on BNB Chain.</p>
        </div>
      </Card>

      <Card title="Withdraw to this account">
        <div className="prForm">
          {!wInfo ? (
            <Loading />
          ) : wInfo.assets.length === 0 ? (
            <p className="prHint">Nothing to withdraw to BNB testnet yet.</p>
          ) : (
            <>
              <AmountInput
                label="Amount"
                value={wAmount}
                onChange={setWAmount}
                disabled={busy}
                max={w ? String(Math.floor(w.max * 1e6) / 1e6) : undefined}
                balance={w ? `Up to ${mask(hidden, amountText(w.max))}` : undefined}
                token={<TokenSelect compact ariaLabel="Withdraw asset" value={w ? wAsset : wInfo.assets[0]!.asset} onChange={setWAsset} options={wInfo.assets.map((a) => ({ value: a.asset, label: a.asset }))} />}
                ariaLabel="Withdraw amount"
              />
              {w && (
                <Rows
                  rows={[
                    { label: "Aster's fee", value: `${w.fee} ${w.asset}` },
                    { label: "Arrives", value: `In this account on BNB testnet, about a minute` },
                    { label: "How", value: "A one-time key locked to the mixnet exit's IP sends it, then is revoked (Aster only allows withdrawals from one IP)" },
                  ]}
                />
              )}
              <button type="button" className="prGhost" disabled={busy || !w || !(Number(clean(wAmount)) > w.fee)} onClick={() => void action.run("withdraw", (opts) => aster.actions.withdraw(subWallet, w!.asset, clean(wAmount), opts), (r) => r.detail)}>
                {action.busy === "withdraw" ? <LoaderCircle size={14} className="prSpin" /> : null} Withdraw to this account
              </button>
            </>
          )}
          <p className="prHint">Public on BNB testnet: Aster's transfer to this account. These are Aster's test tokens, not USDC; the relay doesn't take them back.</p>
        </div>
      </Card>

      <Card title="Deposit from this account">
        <div className="prForm">
          {!chain ? (
            <Loading />
          ) : (
            <>
              <Rows rows={chain.map((c) => ({ label: `${c.asset === "BNB" ? "tBNB" : `${c.asset} (Aster test)`} in this account`, value: mask(hidden, fmtUnits(c.amount, c.decimals, 6)) }))} />
              <AmountInput
                label="Amount"
                value={dAmount}
                onChange={setDAmount}
                disabled={busy}
                max={dMax > 0n ? plainUnits(dMax, 18) : undefined}
                token={<TokenSelect compact ariaLabel="Deposit asset" value={dAsset} onChange={setDAsset} options={chain.map((c) => ({ value: c.asset, label: c.asset }))} />}
                ariaLabel="Deposit amount"
              />
              <button type="button" className="prGhost" disabled={busy || !(Number(clean(dAmount)) > 0)} onClick={() => void action.run("deposit", (opts) => aster.actions.deposit(subWallet, dAsset, clean(dAmount), opts), (r) => r.detail)}>
                {action.busy === "deposit" ? <LoaderCircle size={14} className="prSpin" /> : null} Deposit to Aster
              </button>
            </>
          )}
          <p className="prHint">
            Aster takes its own test USDT, USDF and ASTER (get them by withdrawing first) and tBNB. It doesn't take SNAP!'s test USDC. {subWallet < 0
              ? "A deposit is a public BNB testnet transaction from your main address, paid in BNB or by your gas account."
              : "A deposit is a public BNB testnet transaction from this account. Its network fee is shown on the confirmation sheet (usually paid in its USDC; SNAP! sends it)."}
          </p>
        </div>
      </Card>
      {busy && <ProgressSteps progress={action.progress} />}
      <ErrorText text={action.error} />
      <Notice text={action.notice} hashes={action.hashes} />
      <Cancelled show={action.cancelled} />
    </>
  );
}

const HISTORY: { value: HistoryKind; label: string; symbol?: "perp" | "spot" }[] = [
  { value: "orders", label: "Orders" },
  { value: "trades", label: "Trades", symbol: "perp" },
  { value: "funding", label: "Funding payments" },
  { value: "income", label: "All income" },
  { value: "margin", label: "Position margin", symbol: "perp" },
  { value: "liquidations", label: "Liquidations" },
  { value: "transfers", label: "Deposits and withdrawals" },
  { value: "spot-orders", label: "Spot orders", symbol: "spot" },
  { value: "spot-trades", label: "Spot trades", symbol: "spot" },
];

function History({ aster, subWallet, hidden }: { aster: Aster; subWallet: number; hidden: boolean }) {
  const [kind, setKind] = useState<HistoryKind>("orders");
  const [symbol, setSymbol] = useState("ETHUSDT");
  const [rows, setRows] = useState<HistoryRow[] | null>(null);
  const [error, setError] = useState("");
  const useLinks = useExplorerLinks();
  const k = HISTORY.find((h) => h.value === kind)!;
  const symbols = k.symbol === "spot" ? ["ASTERUSDT", "BTCUSDT", "ETHUSDT"] : ["BTCUSDT", "ETHUSDT", "SOLUSDT", "ASTERUSDT"];
  const load = useCallback(async () => {
    setRows(null);
    try {
      setRows(await aster.actions.history(subWallet, kind, symbol));
      setError("");
    } catch (e) {
      setError(plain(e));
    }
  }, [aster, subWallet, kind, symbol]);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <Card title="History" extra={<Reload onClick={() => void load()} />}>
      <div className="prForm">
        <TokenSelect ariaLabel="History kind" value={kind} onChange={(v) => setKind(v as HistoryKind)} options={HISTORY.map((h) => ({ value: h.value, label: h.label }))} />
        {k.symbol && <TokenSelect ariaLabel="History market" value={symbols.includes(symbol) ? symbol : symbols[0]!} onChange={setSymbol} options={symbols.map((s) => ({ value: s, label: k.symbol === "spot" ? `${base(s)}/USDT` : `${base(s)}-PERP` }))} />}
        <ReadError text={error} onRetry={() => void load()} />
        {!rows && !error && <Loading />}
        {rows && rows.length === 0 && <p className="prHint">Nothing in the last 7 days.</p>}
        {rows && rows.length > 0 && (
          <ul className="ppNotes">
            {rows.slice(0, 50).map((r) => (
              <li key={`${r.id}:${r.time}`}>
                <span>
                  <b>{mask(hidden, r.label)}</b> · {r.detail}
                  {r.amount !== undefined ? ` · ${mask(hidden, `${r.amount > 0 ? "+" : ""}${amountText(r.amount)} ${r.asset ?? ""}`)}` : ""} · {when(r.time)}
                  {/* A BNB testnet deposit or withdrawal links to BscScan (live); an Aster Chain record has no link here. */}
                  {r.hash && r.chainId === CHAIN_ID && useLinks ? <TxLink hash={r.hash} showHash before=" · " /> : r.hash ? ` · ${short(r.hash)}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

/** Position mode, margin mode, account privacy, per-market margin type and leverage, trading keys. */
function SettingsCard({ aster, account, markets, subWallet, after, changed }: { aster: Aster; account: Account; markets: Market[]; subWallet: number; after: () => Promise<void>; changed: () => void }) {
  const [s, setS] = useState<Settings | null>(null);
  const [error, setError] = useState("");
  const [symbol, setSymbol] = useState("ETHUSDT");
  const [lev, setLev] = useState("");
  const load = useCallback(async () => {
    try {
      setS(await aster.actions.settings(subWallet));
      setError("");
    } catch (e) {
      setError(plain(e));
    }
  }, [aster, subWallet]);
  useEffect(() => {
    void load();
  }, [load]);
  const action = useAction(async () => {
    await Promise.all([load(), after()]);
    changed();
  });
  const busy = action.busy !== null;
  const sym = account.symbols?.[symbol];
  useEffect(() => {
    if (sym) setLev(String(sym.leverage));
  }, [symbol, sym?.leverage]); // eslint-disable-line react-hooks/exhaustive-deps
  const open = account.positions.length > 0 || account.orders.length > 0;

  if (error) return <Card title="Settings"><ReadError text={error} onRetry={() => void load()} /></Card>;
  if (!s) return <Card title="Settings"><Loading /></Card>;
  return (
    <>
      <Card title="Settings" extra={<Reload onClick={() => void load()} />}>
        <div className="prForm">
          <span className="prLabel">Account privacy on Aster Chain</span>
          <Segmented<"PRIVATE" | "PUBLIC">
            ariaLabel="Account privacy"
            value={s.privacy ?? "PUBLIC"}
            disabled={busy || !s.privacy}
            onChange={(v) => void action.run("privacy", (opts) => aster.actions.setPrivacy(subWallet, v === "PRIVATE", opts), (r) => r.detail)}
            options={[{ value: "PRIVATE", label: "Private" }, { value: "PUBLIC", label: "Public" }]}
          />
          <p className="prHint">Private keeps balances and positions off Aster Chain's public explorer. Aster itself still sees everything.</p>

          <span className="prLabel">Position mode</span>
          <Segmented<"oneway" | "hedge">
            ariaLabel="Position mode"
            value={s.hedgeMode ? "hedge" : "oneway"}
            disabled={busy || open}
            onChange={(v) => void action.run("mode", (opts) => aster.actions.setPositionMode(subWallet, v === "hedge", opts), (r) => r.detail)}
            options={[{ value: "oneway", label: "One-way" }, { value: "hedge", label: "Hedge" }]}
          />
          {open && <p className="prHint">Close every position and order to change the position mode.</p>}

          <span className="prLabel">Margin mode</span>
          <Segmented<"multi" | "single">
            ariaLabel="Margin mode"
            value={s.multiAssets ? "multi" : "single"}
            disabled={busy}
            onChange={(v) => void action.run("multi", (opts) => aster.actions.setMultiAssets(subWallet, v === "multi", opts), (r) => r.detail)}
            options={[{ value: "multi", label: "Multi-assets" }, { value: "single", label: "Single-asset" }]}
          />
          <p className="prHint">Multi-assets counts USDT, ASTER and BNB as margin. Isolated margin needs single-asset mode.</p>

          <span className="prLabel">Per market</span>
          <TokenSelect ariaLabel="Settings market" value={symbol} onChange={setSymbol} options={markets.map((m) => ({ value: m.symbol, label: `${m.base}-PERP` }))} />
          {sym && (
            <>
              <Segmented<"cross" | "isolated">
                ariaLabel="Margin type"
                value={sym.marginType}
                disabled={busy}
                onChange={(v) => void action.run("marginType", (opts) => aster.actions.setMarginType(subWallet, symbol, v, opts), (r) => r.detail)}
                options={[{ value: "cross", label: "Cross" }, { value: "isolated", label: "Isolated" }]}
              />
              <AmountInput label="Leverage" symbol="x" value={lev} onChange={setLev} disabled={busy} ariaLabel={`Leverage for ${symbol}`} />
              <button type="button" className="prGhost" disabled={busy || Number(lev) === sym.leverage} onClick={() => void action.run("leverage", (opts) => aster.actions.setLeverage(subWallet, symbol, Number(clean(lev)), opts), (r) => r.detail)}>
                Set leverage
              </button>
            </>
          )}
          {s.fees && <Rows rows={[{ label: "Trading fees", value: `${pct(s.fees.taker, 3)} taker, ${pct(s.fees.maker, 3)} maker` }]} />}
          {busy && <ProgressSteps progress={action.progress} />}
          <ErrorText text={action.error} />
          <Notice text={action.notice} hashes={action.hashes} />
          <Cancelled show={action.cancelled} />
        </div>
      </Card>
      <Card title="Trading keys">
        <div className="prForm">
          <Positions
            hidden={false}
            title="Approved for this account"
            empty="No keys."
            positions={s.agents.map((a) => ({
              id: a.address,
              label: a.ours ? `This device's key ${short(a.address)}` : `${a.name} ${short(a.address)}`,
              kind: "other",
              rows: [
                { label: "Can", value: [a.canPerpTrade && "perps", a.canSpotTrade && "spot", a.canWithdraw && "withdraw"].filter(Boolean).join(", ") || "read only" },
                { label: "Expires", value: when(a.expired) },
              ],
            }))}
            action={(p) => (
              <button type="button" className="prGhost" disabled={busy} onClick={() => void action.run(`revoke:${p.id}`, (opts) => aster.actions.revokeAgent(subWallet, p.id as `0x${string}`, opts), (r) => r.detail)}>
                {action.busy === `revoke:${p.id}` ? <LoaderCircle size={14} className="prSpin" /> : null} Revoke
              </button>
            )}
          />
          {!s.spotEnabled && (
            <button type="button" className="prGhost" disabled={busy} onClick={() => void action.run("enableSpot", (opts) => aster.actions.enableSpot(subWallet, opts), (r) => r.detail)}>
              Let this device's key trade spot
            </button>
          )}
          <p className="prHint">Revoking this device's key stops trading here until you approve it again (one signature). Open orders and positions stay at Aster.</p>
        </div>
      </Card>
    </>
  );
}

/** What Aster can see of this account, and the requests it received this session. */
function WhatAsterSees({ subWallet, refreshKey }: { subWallet: number; refreshKey: number }) {
  const [seen, setSeen] = useState<Seen | null>(null);
  useEffect(() => {
    let live = true;
    void adapterOf("aster").then((a) => a.actions.seen(subWallet)).then((s) => live && setSeen(s)).catch(() => {});
    return () => {
      live = false;
    };
  }, [subWallet, refreshKey]);
  if (!seen) return null;
  return (
    <Card title="What Aster sees" extra={<Eye size={16} aria-hidden />}>
      <ul className="ppNotes">
        {seen.sees.map((s) => (
          <li key={s}>
            <span>{s}</span>
          </li>
        ))}
      </ul>
      <h4 className="prLabel">What it doesn't</h4>
      <ul className="ppNotes">
        {seen.hidden.map((s) => (
          <li key={s}>
            <span>{s}</span>
          </li>
        ))}
      </ul>
      <details>
        <summary className="prHint">Requests sent to Aster this session ({seen.requests.length})</summary>
        <ul className="ppNotes">
          {seen.requests.slice(0, 15).map((r, i) => (
            <li key={`${r.at}:${i}`}>
              <span>
                <b>
                  {r.method} {r.path}
                </b>{" "}
                {Object.entries(r.params)
                  .map(([k, v]) => `${k}=${v.length > 14 ? short(v) : v}`)
                  .join(" ")}
              </span>
            </li>
          ))}
        </ul>
      </details>
    </Card>
  );
}
