"use client";
// Flap (flap.sh) inside SNAP!: everything a Flap user does, from the selected account. Trade meme coins on Flap's
// bonding curves (and graduated or Pool Launch tokens on PancakeSwap), look up a token's details and full trade
// history, launch a token (standard or tax, with an image and a first buy), see the tokens this account launched,
// and claim dividends or pass on collected tax. Reads and sends go through snap.protocols.get("flap") (the demo outside
// live mode). Live: the token lists, a token's details, trades and picture name nobody and load direct in Balanced, on
// their own; the account's coins, launches and locks go through Nym, and a failure there shows in its own card with a
// Retry. Each action is one confirmation sheet.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import type { ProtocolAdapters } from "@snap/utils/mock";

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
  NeedFunds,
  adapterOf,
  applyMoved,
  fmtUnits,
  heldOf,
  holdingsOf,
  parseInput,
  plain,
  toAssetUnits,
  useAction,
  useProtocolState,
  Freshness,
  type PanelProps,
} from "./shared";
import { autoGasEnabled, gasCoveredFor, planOf } from "../../gas";
import { accountVia } from "../../snap";
import { mask } from "../../privacy";
import TxLink from "../../TxLink";

type Flap = ProtocolAdapters["flap"];
type A = Flap["actions"];
type FlapToken = Awaited<ReturnType<A["tokens"]>>[number];
type Details = Awaited<ReturnType<A["details"]>>;
type Trade = Awaited<ReturnType<A["history"]>>["trades"][number];
type Dividends = Awaited<ReturnType<A["dividends"]>>;
type Launched = Awaited<ReturnType<A["launched"]>>[number];
type LaunchParams = Parameters<A["launch"]>[1];
type Lock = Awaited<ReturnType<A["locks"]>>[number];
type Plan = Awaited<ReturnType<A["planLaunch"]>>;
type Side = "buy" | "sell";
type Coin = "BNB" | "USDC";
type View = "trade" | "launch" | "mine" | "locks";

const DECIMALS = 18;
const SLIPPAGES = [100, 500, 1500] as const;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const pct = (bps: number) => `${bps / 100}%`;
const ago = (ts?: number) => {
  if (!ts) return "";
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86_400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86_400)} d ago`;
};
const routeText = (r?: string) => (r === "pancakeswap" ? "PancakeSwap v2" : r === "flap" ? "Flap, to its DEX pool" : "Flap bonding curve");
const where = (t: FlapToken) => (t.kind === "pool" ? "Pool Launch token on PancakeSwap" : t.stage === "curve" ? "on the bonding curve" : "graduated to PancakeSwap");
const merge = (list: FlapToken[] | null, more: FlapToken[]) => {
  const have = new Set((list ?? []).map((t) => t.address.toLowerCase()));
  return [...(list ?? []), ...more.filter((t) => !have.has(t.address.toLowerCase()))];
};
/** "3" or "2.5" (percent) to basis points; NaN when it isn't a number. */
const bpsOf = (text: string) => {
  const t = text.trim();
  return /^\d+(\.\d{0,2})?$/.test(t) ? Math.round(Number(t) * 100) : NaN;
};

function TextField({ label, value, onChange, placeholder, disabled, maxLength, inputMode }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; disabled?: boolean; maxLength?: number; inputMode?: "decimal" | "numeric" | "url" }) {
  return (
    <div className="prField">
      <span className="prLabel">{label}</span>
      <div className="prAmount">
        <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={label} disabled={disabled} maxLength={maxLength} inputMode={inputMode} spellCheck={false} />
      </div>
    </div>
  );
}

/** Curve progress as a thin bar (the positions' risk bar style). */
function Progress({ value, label }: { value: number; label: string }) {
  return (
    <div className="ppRisk" aria-label={label} role="img">
      <span style={{ width: `${Math.max(1, Math.min(100, value * 100))}%` }} />
    </div>
  );
}

export default function FlapPanel({ subWallet, wallet, changed, hidden, app, mode = "private" }: PanelProps) {
  // Whether the launch's gas comes out of BNB here: the main account with Cover network fees automatically off, or an
  // account whose own BNB pays (or that no one can pay for). Otherwise it is sponsored and the sheet shows the fee.
  const bnbPaysGas = mode === "main" ? !autoGasEnabled() : planOf(subWallet)?.payer === "account-bnb" || !gasCoveredFor({ index: subWallet });
  const { state, error: stateError, loading: stateLoading, reload, stale, savedAt } = useProtocolState("flap", subWallet, 30_000);
  const [view, setView] = useState<View>("trade");
  const [meta, setMeta] = useState<Flap["meta"] | null>(null);
  const [tokens, setTokens] = useState<FlapToken[] | null>(null);
  const [listError, setListError] = useState("");
  const [listLoading, setListLoading] = useState(false);
  const [boardNext, setBoardNext] = useState<string | null | undefined>(undefined);
  const [olderNext, setOlderNext] = useState<number | null | undefined>(undefined);
  const [moreNote, setMoreNote] = useState("");
  const [moreLoading, setMoreLoading] = useState<"" | "board" | "older">("");
  const [selected, setSelected] = useState<FlapToken | null>(null);
  const [paste, setPaste] = useState("");
  const [pasteError, setPasteError] = useState("");

  const [side, setSide] = useState<Side>("buy");
  const [pay, setPay] = useState<Coin>("USDC");
  const [receive, setReceive] = useState<Coin>("USDC");
  const [amount, setAmount] = useState("");
  const [slippage, setSlippage] = useState<number>(500);
  const [quote, setQuote] = useState<{ out: bigint; bnb: bigint; impactBps?: number; route?: string } | null>(null);
  const [quoteError, setQuoteError] = useState("");

  const after = useCallback(async () => {
    await reload();
    changed();
  }, [reload, changed]);
  const action = useAction(after);

  const loadTokens = useCallback(async () => {
    setListLoading(true);
    setListError("");
    try {
      const a = await adapterOf("flap");
      setMeta(a.meta);
      const list = await a.actions.tokens();
      setTokens(list);
      setBoardNext(undefined);
      setOlderNext(undefined);
      setMoreNote("");
      setSelected((cur) => (cur ? (list.find((t) => t.address === cur.address) ?? cur) : (list.find((t) => t.stage === "curve") ?? list[0] ?? null)));
    } catch (e) {
      setListError(plain(e));
    } finally {
      setListLoading(false);
    }
  }, []);
  useEffect(() => {
    void loadTokens();
  }, [loadTokens]);

  /** The next page of Flap's board (the first list already has page one). */
  async function moreFromBoard() {
    setMoreLoading("board");
    setMoreNote("");
    try {
      const a = await adapterOf("flap");
      let cursor = boardNext ?? undefined;
      if (boardNext === undefined) cursor = (await a.actions.board()).next;
      if (!cursor) {
        setBoardNext(null);
        return;
      }
      const page = await a.actions.board({ cursor });
      setTokens((list) => merge(list, page.tokens));
      setBoardNext(page.next ?? null);
    } catch (e) {
      setMoreNote(plain(e));
    } finally {
      setMoreLoading("");
    }
  }

  /** On-chain activity further back (as far as the RPC keeps logs). */
  async function olderActivity() {
    setMoreLoading("older");
    setMoreNote("");
    try {
      const a = await adapterOf("flap");
      let before = olderNext ?? undefined;
      if (olderNext === undefined) {
        const first = await a.actions.activity();
        before = first.next;
        if (first.note) setMoreNote(first.note);
      }
      if (before === undefined) {
        setOlderNext(null);
        return;
      }
      const page = await a.actions.activity({ before });
      setTokens((list) => merge(list, page.tokens));
      setOlderNext(page.next ?? null);
      setMoreNote(page.note ?? (page.tokens.length === 0 ? "Nothing launched or traded in that stretch." : ""));
    } catch (e) {
      setMoreNote(plain(e));
    } finally {
      setMoreLoading("");
    }
  }

  const held = useMemo(() => (selected && state ? (state.balances.find((b) => b.token?.toLowerCase() === selected.address.toLowerCase())?.amount ?? 0n) : 0n), [selected, state]);
  // USDC from the account's shared balance read (at once); native BNB from the state (the read's BNB counts WBNB too).
  const bal = (sym: Coin) => (sym === "USDC" ? heldOf(wallet, "USDC") : (state?.balances.find((b) => b.symbol === "BNB" && !b.token)?.amount ?? 0n));
  const inDecimals = side === "sell" ? DECIMALS : pay === "USDC" ? 6 : 18;
  const inSymbol = side === "sell" ? (selected?.symbol ?? "") : pay;
  const available = side === "sell" ? held : bal(pay);

  // A live quote while typing (debounced).
  useEffect(() => {
    setQuote(null);
    setQuoteError("");
    if (!selected || !amount.trim()) return;
    let raw: bigint;
    try {
      raw = parseInput(amount, inDecimals);
    } catch {
      return;
    }
    let live = true;
    const t = setTimeout(async () => {
      try {
        const a = await adapterOf("flap");
        if (side === "buy") {
          const bnb = pay === "USDC" ? ((await a.actions.quoteUsdcToBnb(raw)) * 99n) / 100n : raw;
          const q = await a.actions.quoteBuy(selected.address, bnb);
          if (live) setQuote({ out: q.amountOut, bnb, impactBps: q.impactBps, route: q.route });
        } else {
          const q = await a.actions.quoteSell(selected.address, raw, raw <= held ? subWallet : undefined);
          if (live) setQuote({ out: q.amountOut, bnb: q.amountOut, impactBps: q.impactBps, route: q.route });
        }
      } catch (e) {
        if (live) setQuoteError(plain(e));
      }
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [selected, amount, side, pay, inDecimals, held, subWallet]);

  async function lookUp() {
    setPasteError("");
    try {
      const t = await (await adapterOf("flap")).actions.token(paste);
      setSelected(t);
      setTokens((list) => (list && !list.some((x) => x.address === t.address) ? [t, ...list] : list));
      setPaste("");
    } catch (e) {
      setPasteError(plain(e));
    }
  }

  async function pick(address: string, nextSide?: Side) {
    const t = tokens?.find((x) => x.address.toLowerCase() === address.toLowerCase());
    if (t) setSelected(t);
    else {
      try {
        const found = await (await adapterOf("flap")).actions.token(address);
        setSelected(found);
        setTokens((list) => merge(list, [found]));
      } catch {}
    }
    if (nextSide) setSide(nextSide);
    setAmount("");
    setView("trade");
  }

  async function submit() {
    if (!selected) return;
    let raw: bigint;
    try {
      raw = parseInput(amount, inDecimals);
    } catch (e) {
      action.setError(plain(e));
      return;
    }
    const a = await adapterOf("flap");
    if (side === "buy") {
      const token = selected;
      await action.run(
        "buy",
        (opts) => a.actions.buy(subWallet, { token: token.address, pay, amount: raw, slippageBps: slippage }, opts),
        (r) => {
          // USDC paid shows in the shared balances at once.
          if (pay === "USDC") applyMoved(subWallet, [{ asset: "USDC", amount: -raw }]);
          return r.detail;
        },
      );
    } else {
      await action.run("sell", (opts) => a.actions.sell(subWallet, { token: selected.address, amount: raw, receive, slippageBps: slippage }, opts), (r) => r.detail);
    }
    setAmount("");
    setDetailsTick((n) => n + 1);
  }

  // ------------------------------------------------------------------ the selected token's details

  const [details, setDetails] = useState<Details | null>(null);
  const [detailsError, setDetailsError] = useState("");
  const [image, setImage] = useState<string | null>(null);
  const [history, setHistory] = useState<{ trades: Trade[]; source: string } | null>(null);
  const [allTrades, setAllTrades] = useState(false);
  const [dividends, setDividends] = useState<Dividends | null>(null);
  const [detailsTick, setDetailsTick] = useState(0);
  const selectedAddress = selected?.address;
  const selectedVersion = selected?.version;

  useEffect(() => {
    setDetails(null);
    setDetailsError("");
    setImage(null);
    setHistory(null);
    setAllTrades(false);
    if (!selectedAddress) return;
    const ctl = new AbortController();
    void (async () => {
      const a = await adapterOf("flap");
      const [d, h] = await Promise.allSettled([a.actions.details(selectedAddress, { signal: ctl.signal }), a.actions.history(selectedAddress, { signal: ctl.signal })]);
      if (ctl.signal.aborted) return;
      if (d.status === "fulfilled") {
        setDetails(d.value);
        if (d.value.imageCid) a.actions.image(d.value.imageCid, { signal: ctl.signal }).then((u) => !ctl.signal.aborted && setImage(u), () => undefined);
      } else setDetailsError(plain(d.reason));
      if (h.status === "fulfilled") setHistory(h.value);
    })();
    return () => ctl.abort();
  }, [selectedAddress, detailsTick]);

  useEffect(() => {
    setDividends(null);
    if (!selectedAddress || selectedVersion !== 6) return;
    let live = true;
    void (async () => {
      try {
        const d = await (await adapterOf("flap")).actions.dividends(subWallet, selectedAddress);
        if (live) setDividends(d);
      } catch {}
    })();
    return () => {
      live = false;
    };
  }, [selectedAddress, selectedVersion, subWallet, detailsTick, state]);

  async function claim(token: string) {
    const a = await adapterOf("flap");
    await action.run("claim", (opts) => a.actions.claimDividends(subWallet, token as `0x${string}`, opts), (r) => r.detail);
    setDetailsTick((n) => n + 1);
  }
  async function distribute(token: string) {
    const a = await adapterOf("flap");
    await action.run("distribute", (opts) => a.actions.distributeTax(subWallet, token as `0x${string}`, opts), (r) => r.detail);
    setDetailsTick((n) => n + 1);
    void loadLaunched();
  }

  // ------------------------------------------------------------------ launch

  const [lName, setLName] = useState("");
  const [lSymbol, setLSymbol] = useState("");
  const [lKind, setLKind] = useState<"standard" | "tax">("standard");
  const [lImage, setLImage] = useState<{ bytes: Uint8Array; type: string; name: string } | null>(null);
  const [lPreview, setLPreview] = useState<string | null>(null);
  const [lDesc, setLDesc] = useState("");
  const [lWeb, setLWeb] = useState("");
  const [lX, setLX] = useState("");
  const [lTg, setLTg] = useState("");
  const [lBuyTax, setLBuyTax] = useState("3");
  const [lSellTax, setLSellTax] = useState("3");
  const [lDays, setLDays] = useState("30");
  const [lCreator, setLCreator] = useState("50");
  const [lHolders, setLHolders] = useState("50");
  const [lBurn, setLBurn] = useState("0");
  const [lLiquidity, setLLiquidity] = useState("0");
  const [lPay, setLPay] = useState<Coin>("USDC");
  const [lFirst, setLFirst] = useState("");
  const [lLock, setLLock] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planError, setPlanError] = useState("");
  const [lastLaunch, setLastLaunch] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(
    () => () => {
      if (lPreview) URL.revokeObjectURL(lPreview);
    },
    [lPreview],
  );

  async function chooseImage(file: File | undefined) {
    setLImage(null);
    setLPreview(null);
    if (!file) return;
    setLImage({ bytes: new Uint8Array(await file.arrayBuffer()), type: file.type, name: file.name });
    setLPreview(URL.createObjectURL(file));
  }

  /** The launch as the adapter takes it, or a plain error. */
  const launchParams = useCallback((): LaunchParams => {
    const first = lFirst.trim() ? parseInput(lFirst, lPay === "USDC" ? 6 : 18) : 0n;
    const p: LaunchParams = {
      name: lName,
      symbol: lSymbol,
      kind: lKind,
      ...(lImage ? { image: { bytes: lImage.bytes, type: lImage.type }, description: lDesc, website: lWeb, twitter: lX, telegram: lTg } : {}),
      ...(first > 0n ? { initialBuy: { pay: lPay, amount: first } } : {}),
      lockSalt: lLock,
    };
    if (lKind === "tax") {
      const days = Number(lDays.trim());
      p.tax = { buyBps: bpsOf(lBuyTax), sellBps: bpsOf(lSellTax), days: Number.isInteger(days) ? days : NaN, creatorBps: bpsOf(lCreator), holdersBps: bpsOf(lHolders), burnBps: bpsOf(lBurn), liquidityBps: bpsOf(lLiquidity) };
    }
    return p;
  }, [lName, lSymbol, lKind, lImage, lDesc, lWeb, lX, lTg, lFirst, lPay, lLock, lDays, lBuyTax, lSellTax, lCreator, lHolders, lBurn, lLiquidity]);

  useEffect(() => {
    setPlan(null);
    setPlanError("");
    if (view !== "launch" || !lName.trim() || !lSymbol.trim()) return;
    let live = true;
    const t = setTimeout(async () => {
      try {
        const p = await (await adapterOf("flap")).actions.planLaunch(subWallet, launchParams());
        if (live) setPlan(p);
      } catch (e) {
        if (live) setPlanError(plain(e));
      }
    }, 500);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [view, lName, lSymbol, launchParams, subWallet]);

  async function launch() {
    let p: LaunchParams;
    try {
      p = launchParams();
    } catch (e) {
      action.setError(plain(e));
      return;
    }
    const a = await adapterOf("flap");
    const r = await action.run("launch", (opts) => a.actions.launch(subWallet, p, opts), (x) => x.detail);
    if (r) {
      setLastLaunch(r.token);
      setLName("");
      setLSymbol("");
      setLFirst("");
      setLDesc("");
      setLWeb("");
      setLX("");
      setLTg("");
      setLLock(false);
      void chooseImage(undefined);
      if (fileRef.current) fileRef.current.value = "";
      void loadLaunched();
    }
  }

  // ------------------------------------------------------------------ your launches

  const [launched, setLaunched] = useState<Launched[] | null>(null);
  const [launchedError, setLaunchedError] = useState("");
  const [launchedLoading, setLaunchedLoading] = useState(false);
  const loadLaunched = useCallback(async () => {
    setLaunchedLoading(true);
    setLaunchedError("");
    try {
      setLaunched(await (await adapterOf("flap")).actions.launched(subWallet));
    } catch (e) {
      setLaunchedError(plain(e));
    } finally {
      setLaunchedLoading(false);
    }
  }, [subWallet]);
  useEffect(() => {
    if (view === "mine") void loadLaunched();
  }, [view, loadLaunched]);

  // ------------------------------------------------------------------ locks (Flap's Token Locker)

  const [locks, setLocks] = useState<Lock[] | null>(null);
  const [locksError, setLocksError] = useState("");
  const [locksLoading, setLocksLoading] = useState(false);
  const [kToken, setKToken] = useState("");
  const [kAmount, setKAmount] = useState("");
  const [kStartDays, setKStartDays] = useState("30");
  const [kVest, setKVest] = useState<"once" | "vest">("once");
  const [kFirst, setKFirst] = useState("20");
  const [kEvery, setKEvery] = useState("30");
  const [kEach, setKEach] = useState("10");
  const [handOver, setHandOver] = useState<{ id: number; to: string } | null>(null);
  const loadLocks = useCallback(async () => {
    setLocksLoading(true);
    setLocksError("");
    try {
      setLocks(await (await adapterOf("flap")).actions.locks(subWallet));
    } catch (e) {
      setLocksError(plain(e));
    } finally {
      setLocksLoading(false);
    }
  }, [subWallet]);
  useEffect(() => {
    if (view === "locks") void loadLocks();
  }, [view, loadLocks]);
  const lockable = useMemo(() => (state ? state.balances.filter((b) => b.token && b.decimals === DECIMALS && b.amount > 0n && state.positions.some((p) => p.id.toLowerCase() === b.token!.toLowerCase())) : []), [state]);
  useEffect(() => {
    if (!kToken && lockable[0]?.token) setKToken(lockable[0].token);
  }, [lockable, kToken]);

  async function lockNow() {
    let amountRaw: bigint;
    try {
      amountRaw = parseInput(kAmount, DECIMALS);
    } catch (e) {
      action.setError(plain(e));
      return;
    }
    const days = Number(kStartDays.trim());
    if (!(days > 0)) {
      action.setError("Start the release at least a day from now");
      return;
    }
    const schedule =
      kVest === "once"
        ? { start: Math.floor(Date.now() / 1000) + Math.round(days * 86_400), firstBps: 10_000, everyDays: 0, eachBps: 0 }
        : { start: Math.floor(Date.now() / 1000) + Math.round(days * 86_400), firstBps: bpsOf(kFirst), everyDays: Number(kEvery.trim()), eachBps: bpsOf(kEach) };
    const a = await adapterOf("flap");
    const r = await action.run("lock", (opts) => a.actions.lockTokens(subWallet, { token: kToken as `0x${string}`, amount: amountRaw, schedule }, opts), (x) => x.detail);
    if (r) {
      setKAmount("");
      void loadLocks();
    }
  }
  async function lockAction(kind: "claim" | "collect" | "transfer" | "renounce", id: number, to?: string) {
    const a = await adapterOf("flap");
    const r = await action.run(kind, (opts) =>
      kind === "claim" ? a.actions.claimLock(subWallet, id, opts) : kind === "collect" ? a.actions.collectLock(subWallet, id, opts) : kind === "transfer" ? a.actions.transferLock(subWallet, id, to ?? "", opts) : a.actions.renounceLock(subWallet, id, opts),
    (x) => x.detail);
    if (r) {
      setHandOver(null);
      void loadLocks();
    }
  }

  // ------------------------------------------------------------------ render

  const outSymbol = side === "buy" ? (selected?.symbol ?? "") : receive === "USDC" ? "BNB, then swapped to USDC" : "BNB";
  const dex = (quote?.route ?? selected?.route) === "pancakeswap";
  const quoteRows = selected
    ? [
        ...(quote
          ? [
              ...(side === "buy" && pay === "USDC" ? [{ label: "Swapped to", value: `about ${fmtUnits(quote.bnb, 18, 6)} BNB on PancakeSwap` }] : []),
              { label: "Receive about", value: `${fmtUnits(quote.out, DECIMALS, side === "buy" ? 2 : 6)} ${outSymbol}` },
              ...(quote.impactBps !== undefined ? [{ label: "Price impact", value: `${(quote.impactBps / 100).toFixed(2)}%${quote.impactBps >= 2000 ? " (too much: trade less)" : ""}` }] : []),
              { label: "Route", value: routeText(quote.route) },
            ]
          : []),
        { label: "Fees", value: `${dex ? "PancakeSwap 0.25%" : "Flap 1%"}${(side === "buy" ? selected.buyTaxBps : selected.sellTaxBps) > 0 ? ` + token tax ${pct(side === "buy" ? selected.buyTaxBps : selected.sellTaxBps)}` : ""}` },
        { label: "Slippage", value: pct(slippage) },
      ]
    : [];

  const tradesShown = history ? (allTrades ? history.trades : history.trades.slice(0, 8)) : [];
  const busy = !!action.busy;
  /** What a buy needs beyond what the account holds (0 when it holds enough, or while BNB isn't read yet). */
  const shortfallOf = (raw: bigint) => (side === "buy" && (pay === "USDC" || state) && raw > available ? raw - available : 0n);
  const typed = (() => {
    try {
      return amount.trim() ? parseInput(amount, inDecimals) : 0n;
    } catch {
      return 0n;
    }
  })();
  const missing = shortfallOf(typed);
  const status = (
    <>
      {action.busy && <ProgressSteps progress={action.progress} />}
      <ErrorText text={action.error} />
      <Notice text={action.notice} hashes={action.hashes} />
      <Cancelled show={action.cancelled} />
    </>
  );

  return (
    <div className="ppPanel">
      <p className="ppSummary">
        {mode === "main"
          ? "Flap sees your main address and every trade or launch it makes, in public, tied to everything else that address does."
          : <>Flap sees this account&apos;s address and every trade or launch it makes, in public. It doesn&apos;t see you: the relay funded the account, with no on-chain link to your main account.</>}
      </p>
      <Notes notes={meta?.notes} mainNotes={meta?.mainNotes} mode={mode} />
      <Segmented<View>
        ariaLabel="Flap section"
        value={view}
        onChange={(v) => {
          setView(v);
          action.clear();
        }}
        options={[
          { value: "trade", label: "Trade" },
          { value: "launch", label: "Launch a token" },
          { value: "mine", label: "Your launches" },
          { value: "locks", label: "Locks" },
        ]}
        disabled={busy}
      />

      {view === "trade" && (
        <>
          <div className="ppCols">
            <Card title="Meme coins" extra={<Reload onClick={() => void loadTokens()} loading={listLoading} />}>
              <ReadError text={listError} onRetry={() => void loadTokens()} loading={listLoading} />
              {!tokens && !listError && <Loading text="Reading Flap's curves…" />}
              {tokens && tokens.length === 0 && <p className="prHint">Nothing traded on Flap testnet in the last 75 minutes. Paste a token address below.</p>}
              {tokens && tokens.length > 0 && (
                <ul className="prList" aria-label="Flap tokens" style={{ maxHeight: 340, overflowY: "auto" }}>
                  {tokens.map((t) => (
                    <li key={t.address}>
                      <button
                        type="button"
                        aria-pressed={selected?.address === t.address}
                        onClick={() => {
                          setSelected(t);
                          setAmount("");
                        }}
                        style={{ display: "flex", width: "100%", justifyContent: "space-between", gap: 8, padding: "8px 10px", borderRadius: 10, textAlign: "left", background: selected?.address === t.address ? "var(--soft)" : "transparent" }}
                      >
                        <span style={{ minWidth: 0 }}>
                          <b>{t.symbol}</b> <small className="prMuted">{t.name}</small>
                          <br />
                          <small className="prMuted">
                            {t.stage === "curve" ? `Curve ${(t.progress * 100).toFixed(2)}%` : t.kind === "pool" ? "Pool Launch" : "On PancakeSwap"}
                            {t.buyTaxBps || t.sellTaxBps ? ` · tax ${pct(Math.max(t.buyTaxBps, t.sellTaxBps))}` : ""}
                            {t.lastActive ? ` · ${ago(t.lastActive)}` : ""}
                          </small>
                        </span>
                        <small className="prMuted" style={{ whiteSpace: "nowrap" }}>
                          {t.marketCapUsd != null && t.stage !== "curve" ? `$${Math.round(t.marketCapUsd).toLocaleString("en-US")} cap` : `${fmtUnits(t.marketCap, 18, 2)} BNB cap`}
                        </small>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {tokens && (
                <div className="ppPositionActions">
                  <button type="button" className="key sm" onClick={() => void moreFromBoard()} disabled={!!moreLoading || boardNext === null}>
                    {moreLoading === "board" ? "Loading…" : boardNext === null ? "End of Flap's board" : "More from Flap's board"}
                  </button>
                  <button type="button" className="key sm" onClick={() => void olderActivity()} disabled={!!moreLoading || olderNext === null}>
                    {moreLoading === "older" ? "Reading older blocks…" : olderNext === null ? "No older activity" : "Older activity"}
                  </button>
                </div>
              )}
              {moreNote && <p className="prHint">{moreNote}</p>}
              <div className="prField">
                <span className="prLabel">Or paste a Flap token address</span>
                <div className="prAmount">
                  <input value={paste} onChange={(e) => setPaste(e.target.value)} placeholder="0x…7777" aria-label="Flap token address" spellCheck={false} />
                  <button type="button" className="key sm prMax" onClick={() => void lookUp()} disabled={!paste.trim()} aria-label="Look up token">
                    <Search size={14} />
                  </button>
                </div>
              </div>
              <ErrorText text={pasteError} />
            </Card>

            <Card title={selected ? `Trade ${selected.symbol}` : "Trade"}>
              {!selected ? (
                <p className="prHint">Pick a token to trade.</p>
              ) : (
                <div className="prForm">
                  <p className="prHint">
                    {selected.name} · <code>{short(selected.address)}</code> · {where(selected)}
                  </p>
                  <Segmented<Side>
                    ariaLabel="Buy or sell"
                    value={side}
                    onChange={(v) => {
                      setSide(v);
                      setAmount("");
                    }}
                    options={[
                      { value: "buy", label: "Buy" },
                      { value: "sell", label: "Sell" },
                    ]}
                    disabled={busy}
                  />
                  {side === "buy" ? (
                    <Segmented<Coin>
                      ariaLabel="Pay with"
                      value={pay}
                      onChange={(v) => {
                        setPay(v);
                        setAmount("");
                      }}
                      options={[
                        { value: "USDC", label: "Pay with USDC" },
                        { value: "BNB", label: "Pay with BNB" },
                      ]}
                      disabled={busy}
                    />
                  ) : (
                    <Segmented<Coin>
                      ariaLabel="Receive"
                      value={receive}
                      onChange={setReceive}
                      options={[
                        { value: "USDC", label: "Get USDC" },
                        { value: "BNB", label: "Get BNB" },
                      ]}
                      disabled={busy}
                    />
                  )}
                  <AmountInput
                    value={amount}
                    onChange={setAmount}
                    symbol={inSymbol}
                    label={side === "buy" ? "Pay" : "Sell"}
                    balance={state ? `Balance ${mask(hidden, fmtUnits(available, inDecimals, side === "sell" ? 2 : 4))} ${inSymbol}` : undefined}
                    max={side === "sell" && held > 0n ? fmtUnits(held, DECIMALS, 18).replace(/,/g, "") : undefined}
                    disabled={busy}
                  />
                  {side === "buy" && pay === "BNB" && !gasCoveredFor({ index: subWallet }) && <p className="prHint">Keep about 0.0003 BNB for gas. With little BNB, pay with USDC instead.</p>}
                  <Segmented<string>
                    ariaLabel="Slippage"
                    value={String(slippage)}
                    onChange={(v) => setSlippage(Number(v))}
                    options={SLIPPAGES.map((s) => ({ value: String(s), label: `${pct(s)} slippage` }))}
                    disabled={busy}
                  />
                  <Rows rows={quoteRows} />
                  <ErrorText text={quoteError} />
                  {status}
                  {missing > 0n && (
                    <NeedFunds
                      appId={app.id}
                      appName={app.name}
                      wallet={wallet}
                      asset={pay}
                      need={pay === "USDC" ? typed : toAssetUnits(typed + 999_999_999_999n, 18, "BNB")}
                      have={pay === "USDC" ? available : toAssetUnits(available, 18, "BNB")}
                      hidden={hidden}
                    />
                  )}
                  <button type="button" className="key primary" onClick={() => void submit()} disabled={busy || !amount.trim() || missing > 0n}>
                    {action.busy === "buy" ? "Buying…" : action.busy === "sell" ? "Selling…" : side === "buy" ? `Buy ${selected.symbol}` : `Sell ${selected.symbol}`}
                  </button>
                  {side === "sell" && receive === "USDC" && <p className="prHint">USDC and BNB from a sale stay in this account. Move them back to your private balance on the Accounts page.</p>}
                </div>
              )}
            </Card>
          </div>

          {selected && (
            <Card title={`About ${selected.symbol}`} extra={<Reload onClick={() => setDetailsTick((n) => n + 1)} loading={!details && !detailsError} />}>
              <ReadError text={detailsError} onRetry={() => setDetailsTick((n) => n + 1)} />
              {!details && !detailsError && <Loading text="Reading the token…" />}
              {details && (
                <>
                  <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
                    {image && <img src={image} alt={`${selected.symbol} logo`} width={56} height={56} style={{ borderRadius: 12, objectFit: "cover", flex: "none" }} />}
                    <div style={{ minWidth: 0 }}>
                      {details.description && <p className="prHint">{details.description}</p>}
                      {details.links.length > 0 && (
                        <p className="prHint">
                          {details.links.map((l) => (
                            <span key={l.label} style={{ marginRight: 10 }}>
                              {l.label}: <code>{l.url}</code>
                            </span>
                          ))}
                        </p>
                      )}
                    </div>
                  </div>
                  {details.token.stage === "curve" && <Progress value={details.token.progress} label={`Curve progress ${(details.token.progress * 100).toFixed(2)}%`} />}
                  <Rows
                    rows={[
                      { label: "Where", value: `${where(details.token)}${details.token.stage === "curve" ? ` · ${(details.token.progress * 100).toFixed(2)}% to graduation` : ""}` },
                      { label: "Price", value: `${fmtUnits(details.token.price, 18, 12)} BNB` },
                      { label: "Market cap", value: `${fmtUnits(details.token.marketCap, 18, 3)} BNB` },
                      { label: details.token.stage === "curve" ? "BNB on the curve" : "BNB in the pool", value: fmtUnits(details.token.reserve, 18, 4) },
                      ...(details.volume24h ? [{ label: "Volume 24h", value: `${Number(details.volume24h).toLocaleString("en-US", { maximumFractionDigits: 4 })} BNB` }] : []),
                      { label: "Tax", value: details.token.buyTaxBps || details.token.sellTaxBps ? `${pct(details.token.buyTaxBps)} buy, ${pct(details.token.sellTaxBps)} sell` : "None" },
                      ...(details.tax
                        ? [
                            {
                              label: "Tax goes",
                              value:
                                [
                                  details.tax.creatorBps && `${pct(details.tax.creatorBps)} creator${details.tax.vault ? " (a vault)" : ""}`,
                                  details.tax.holdersBps && `${pct(details.tax.holdersBps)} holders`,
                                  details.tax.burnBps && `${pct(details.tax.burnBps)} burn`,
                                  details.tax.liquidityBps && `${pct(details.tax.liquidityBps)} liquidity`,
                                ]
                                  .filter(Boolean)
                                  .join(", ") || "—",
                            },
                            { label: "Paid out", value: `${fmtUnits(details.tax.sentToCreator, 18, 6)} BNB to the creator, ${fmtUnits(details.tax.sentToHolders, 18, 6)} BNB to holders` },
                            ...(details.tax.vault ? [{ label: "Vault", value: `${short(details.tax.vault.address)} · ${details.tax.vault.official ? "official" : "not official"}, risk ${["unverified", "low", "low-medium", "medium", "high"][details.tax.vault.riskLevel] ?? details.tax.vault.riskLevel}` }] : []),
                          ]
                        : []),
                      ...(details.gate ? [{ label: "Agent ID gate", value: `Only holders of an NFT from ${short(details.gate.nft)} can trade it on the curve${details.gate.capBps ? `, each up to ${pct(details.gate.capBps)} of the supply` : ""}` }] : []),
                      ...(details.creator ? [{ label: "Creator", value: <code>{short(details.creator)}</code> }] : []),
                      ...(details.createdAt ? [{ label: "Launched", value: ago(details.createdAt) }] : []),
                      ...(details.holders && details.holders.length > 0 ? [{ label: "Top holders", value: details.holders.slice(0, 5).map((h) => `${short(h.address)} ${h.amount}`).join(" · ") }] : []),
                    ]}
                  />
                  {details.apiError && <p className="prHint">Flap&apos;s API didn&apos;t answer ({details.apiError}); the rest is from the chain.</p>}
                  {dividends && (dividends.pending > 0n || dividends.balance > 0n || dividends.waiting > 0n) && (
                    <>
                      <Rows
                        rows={[
                          { label: "Your dividends", value: mask(hidden, `${fmtUnits(dividends.pending, 18, 6)} BNB ready · ${fmtUnits(dividends.claimed, 18, 6)} BNB claimed`) },
                          { label: "Tax waiting", value: `${fmtUnits(dividends.waiting, 18, 6)} BNB not yet passed on` },
                        ]}
                      />
                      <div className="ppPositionActions">
                        <button type="button" className="key sm" onClick={() => void claim(dividends.token)} disabled={busy || (dividends.pending === 0n && dividends.waiting === 0n)}>
                          {action.busy === "claim" ? "Claiming…" : "Claim dividends"}
                        </button>
                        <button type="button" className="key sm" onClick={() => void distribute(dividends.token)} disabled={busy || dividends.waiting === 0n}>
                          {action.busy === "distribute" ? "Passing on…" : "Pass on the tax"}
                        </button>
                      </div>
                    </>
                  )}
                </>
              )}
              <h4 className="prLabel" style={{ marginTop: 12 }}>
                Trades{history ? (history.source === "flap" ? " (every curve trade, from Flap)" : " (last 75 minutes, from the chain)") : ""}
              </h4>
              {!history && <Loading text="Reading trades…" />}
              {history && history.trades.length === 0 && <p className="prHint">No trades yet.</p>}
              {history && history.trades.length > 0 && (
                <ul className="prList" aria-label={`${selected.symbol} trades`}>
                  {tradesShown.map((t) => (
                    <li key={`${t.tx}:${t.side}:${t.amount}`} style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "4px 2px" }}>
                      <small>
                        <b className={t.side === "buy" ? "up" : "down"}>{t.side === "buy" ? "Buy" : "Sell"}</b> {t.amount} {selected.symbol} for {t.bnb} BNB
                      </small>
                      <small className="prMuted" style={{ whiteSpace: "nowrap" }}>
                        {short(t.trader)} · {ago(t.time)}
                        <TxLink hash={t.tx} before=" · " />
                      </small>
                    </li>
                  ))}
                </ul>
              )}
              {history && history.trades.length > 8 && (
                <button type="button" className="key sm" onClick={() => setAllTrades((v) => !v)}>
                  {allTrades ? "Show fewer" : `Show all ${history.trades.length} trades`}
                </button>
              )}
            </Card>
          )}

          <Card title="Your meme coins" extra={<><Freshness stale={stale} loading={stateLoading} savedAt={savedAt} /><Reload onClick={() => void reload()} loading={stateLoading} /></>}>
            <ReadError text={stateError} onRetry={() => void reload()} loading={stateLoading} />
            {!state && !stateError && <Loading />}
            {state && (
              <>
                <Alerts alerts={state.alerts} onRetry={() => void reload()} loading={stateLoading} />
                <Balances balances={holdingsOf(wallet, state.balances)} hidden={hidden} wallet={wallet} />
                <Positions
                  positions={state.positions}
                  hidden={hidden}
                  title="Holdings"
                  empty="No Flap tokens in this account yet."
                  action={(p) => (
                    <>
                      <button type="button" className="key sm" onClick={() => void pick(p.id, "sell")}>
                        Sell
                      </button>
                      {p.rows.some((r) => r.label === "Dividends to claim") && (
                        <button type="button" className="key sm" onClick={() => void claim(p.id)} disabled={busy}>
                          Claim dividends
                        </button>
                      )}
                    </>
                  )}
                />
              </>
            )}
          </Card>
        </>
      )}

      {view === "launch" && (
        <Card title="Launch a token">
          <div className="prForm">
            <p className="prHint">
              The token launches on Flap&apos;s bonding curve from this account, which Flap shows as its creator. It graduates to PancakeSwap when 80% of the supply is sold.
            </p>
            <TextField label="Name" value={lName} onChange={setLName} placeholder="Snap Sunrise" maxLength={32} disabled={busy} />
            <TextField label="Symbol" value={lSymbol} onChange={(v) => setLSymbol(v.toUpperCase())} placeholder="SUN" maxLength={12} disabled={busy} />
            <div className="prField">
              <span className="prLabel">Image (optional: PNG, JPEG, GIF or WebP, up to 1 MB)</span>
              <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                {lPreview && <img src={lPreview} alt="Chosen token image" width={48} height={48} style={{ borderRadius: 10, objectFit: "cover" }} />}
                <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/gif,image/webp" aria-label="Token image" onChange={(e) => void chooseImage(e.target.files?.[0])} disabled={busy} />
              </div>
            </div>
            {lImage && (
              <>
                <TextField label="Description" value={lDesc} onChange={setLDesc} placeholder="What the token is about" maxLength={500} disabled={busy} />
                <TextField label="Website" value={lWeb} onChange={setLWeb} placeholder="https://…" inputMode="url" disabled={busy} />
                <TextField label="X (Twitter)" value={lX} onChange={setLX} placeholder="https://x.com/…" inputMode="url" disabled={busy} />
                <TextField label="Telegram" value={lTg} onChange={setLTg} placeholder="https://t.me/…" inputMode="url" disabled={busy} />
                <p className="prHint">
                  {accountVia() === "nym" && mode !== "main"
                    ? "The image, description and links go to Flap's IPFS after you confirm, through the mixnet: public and permanent, but not linked to your IP."
                    : "The image, description and links go to Flap's IPFS after you confirm: public and permanent."}
                </p>
              </>
            )}
            <Segmented<"standard" | "tax">
              ariaLabel="Token type"
              value={lKind}
              onChange={setLKind}
              options={[
                { value: "standard", label: "Standard (no tax)" },
                { value: "tax", label: "Tax token" },
              ]}
              disabled={busy}
            />
            {lKind === "tax" && (
              <>
                <div className="ppCols">
                  <TextField label="Buy tax %" value={lBuyTax} onChange={setLBuyTax} inputMode="decimal" disabled={busy} />
                  <TextField label="Sell tax %" value={lSellTax} onChange={setLSellTax} inputMode="decimal" disabled={busy} />
                  <TextField label="For days" value={lDays} onChange={setLDays} inputMode="numeric" disabled={busy} />
                </div>
                <p className="prHint">Each tax is 0, or 1% to 10%. Where it goes (must add up to 100%):</p>
                <div className="ppCols">
                  <TextField label="To you %" value={lCreator} onChange={setLCreator} inputMode="decimal" disabled={busy} />
                  <TextField label="To holders %" value={lHolders} onChange={setLHolders} inputMode="decimal" disabled={busy} />
                  <TextField label="Burned %" value={lBurn} onChange={setLBurn} inputMode="decimal" disabled={busy} />
                  <TextField label="To liquidity %" value={lLiquidity} onChange={setLLiquidity} inputMode="decimal" disabled={busy} />
                </div>
                <p className="prHint">Holders of 10,000 tokens or more earn the holders&apos; share as BNB dividends. Your share reaches this account when the tax is passed on.</p>
              </>
            )}
            <Segmented<Coin>
              ariaLabel="First buy pays with"
              value={lPay}
              onChange={(v) => {
                setLPay(v);
                setLFirst("");
              }}
              options={[
                { value: "USDC", label: "First buy with USDC" },
                { value: "BNB", label: "First buy with BNB" },
              ]}
              disabled={busy}
            />
            <AmountInput label="First buy (optional)" symbol={lPay} value={lFirst} onChange={setLFirst} balance={state ? `Balance ${mask(hidden, fmtUnits(bal(lPay), lPay === "USDC" ? 6 : 18, 4))} ${lPay}` : undefined} disabled={busy} />
            <label className="prHint">
              <input type="checkbox" checked={lLock} onChange={(e) => setLLock(e.target.checked)} disabled={busy} /> Reserve the address first (0.01 BNB to Flap), so nobody can launch another token at it
            </label>
            <Rows
              rows={
                plan
                  ? [
                      ...(plan.bnbIn > 0n ? [{ label: "First buy", value: `about ${fmtUnits(plan.tokensOut, 18, 0)} ${lSymbol.trim()} for ${fmtUnits(plan.bnbIn, 18, 6)} BNB` }] : []),
                      // An account's launch is sponsored (its fee in USDC, WBNB, its BNB or the gas account): no BNB gas
                      // line unless its own BNB pays; the main account, only with Cover network fees automatically off.
                      bnbPaysGas
                        ? { label: "Gas", value: `up to ${fmtUnits(plan.gas, 18, 5)} BNB` }
                        : { label: "Network fee", value: mode === "main" ? "On the confirmation sheet" : "On the confirmation sheet (paid through SNAP!)" },
                      ...(plan.lockFee > 0n ? [{ label: "Reserve fee", value: `${fmtUnits(plan.lockFee, 18, 3)} BNB` }] : []),
                      { label: "Address", value: `ends in ${lKind === "tax" ? "7777" : "8888"} (Flap requires it; found when you launch)` },
                    ]
                  : []
              }
            />
            <ErrorText text={planError} />
            {status}
            {lastLaunch && !busy && (
              <button type="button" className="key sm" onClick={() => void pick(lastLaunch)}>
                Trade {short(lastLaunch)}
              </button>
            )}
            <button type="button" className="key primary" onClick={() => void launch()} disabled={busy || !lName.trim() || !lSymbol.trim() || !!planError}>
              {action.busy === "launch" ? "Launching…" : `Launch ${lSymbol.trim() || "token"}`}
            </button>
          </div>
        </Card>
      )}

      {view === "mine" && (
        <Card title="Tokens you launched" extra={<Reload onClick={() => void loadLaunched()} loading={launchedLoading} />}>
          <ErrorText text={launchedError} />
          {!launched && !launchedError && <Loading text="Reading your launches…" />}
          {launched && launched.length === 0 && <p className="prHint">This account hasn&apos;t launched a token yet (SNAP! remembers its launches; the chain&apos;s last 75 minutes of launches are checked too).</p>}
          {launched && launched.length > 0 && (
            <ul className="ppPositions" aria-label="Tokens you launched" style={{ listStyle: "none", padding: 0 }}>
              {launched.map((l) => (
                <li key={l.token.address} className="ppPosition">
                  <div className="ppPositionHead">
                    <b>
                      {l.token.symbol} · {l.token.name}
                    </b>
                  </div>
                  {l.token.stage === "curve" && <Progress value={l.token.progress} label={`Curve progress ${(l.token.progress * 100).toFixed(2)}%`} />}
                  <dl className="ppRows">
                    {[
                      { label: "Address", value: l.token.address },
                      { label: "Where", value: `${where(l.token)}${l.token.stage === "curve" ? ` · ${(l.token.progress * 100).toFixed(2)}%` : ""}` },
                      { label: "Market cap", value: `${fmtUnits(l.token.marketCap, 18, 3)} BNB` },
                      { label: "Tax", value: l.token.buyTaxBps || l.token.sellTaxBps ? `${pct(l.token.buyTaxBps)} buy, ${pct(l.token.sellTaxBps)} sell` : "None" },
                      ...(l.earned !== undefined ? [{ label: "Tax paid to you", value: mask(hidden, `${fmtUnits(l.earned, 18, 6)} BNB`) }] : []),
                      ...(l.at
                        ? [
                            {
                              label: "Launched",
                              value: (
                                <>
                                  {ago(Math.floor(l.at / 1000))}
                                  <TxLink hash={l.hash} before=" · " />
                                </>
                              ),
                            },
                          ]
                        : []),
                    ].map((r) => (
                      <div key={r.label}>
                        <dt>{r.label}</dt>
                        <dd>{r.value}</dd>
                      </div>
                    ))}
                  </dl>
                  <div className="ppPositionActions">
                    <button type="button" className="key sm" onClick={() => void pick(l.token.address)}>
                      Trade
                    </button>
                    {l.token.version === 6 && (
                      <button type="button" className="key sm" onClick={() => void distribute(l.token.address)} disabled={busy}>
                        Pass on the tax
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {status}
        </Card>
      )}

      {view === "locks" && (
        <>
          <Card title="Lock tokens">
            <div className="prForm">
              <p className="prHint">
                Flap&apos;s Token Locker holds tokens under a vesting schedule. A tax token&apos;s locked tokens keep earning its dividends (Flap keeps 5% of them). The lock and its schedule are public.
              </p>
              {lockable.length === 0 ? (
                <p className="prHint">This account holds no Flap tokens to lock. Buy or launch one first.</p>
              ) : (
                <>
                  <Segmented<string> ariaLabel="Token to lock" value={kToken} onChange={setKToken} options={lockable.map((b) => ({ value: b.token!, label: b.symbol }))} disabled={busy} />
                  <AmountInput
                    label="Lock"
                    symbol={lockable.find((b) => b.token === kToken)?.symbol}
                    value={kAmount}
                    onChange={setKAmount}
                    balance={`Balance ${mask(hidden, fmtUnits(lockable.find((b) => b.token === kToken)?.amount ?? 0n, DECIMALS, 2))}`}
                    max={fmtUnits(lockable.find((b) => b.token === kToken)?.amount ?? 0n, DECIMALS, 18).replace(/,/g, "")}
                    disabled={busy}
                  />
                  <Segmented<"once" | "vest">
                    ariaLabel="Release"
                    value={kVest}
                    onChange={setKVest}
                    options={[
                      { value: "once", label: "Release all at once" },
                      { value: "vest", label: "Vest over time" },
                    ]}
                    disabled={busy}
                  />
                  <TextField label="First release in days" value={kStartDays} onChange={setKStartDays} inputMode="decimal" disabled={busy} />
                  {kVest === "vest" && (
                    <div className="ppCols">
                      <TextField label="Released then %" value={kFirst} onChange={setKFirst} inputMode="decimal" disabled={busy} />
                      <TextField label="Then every days" value={kEvery} onChange={setKEvery} inputMode="decimal" disabled={busy} />
                      <TextField label="Released each time %" value={kEach} onChange={setKEach} inputMode="decimal" disabled={busy} />
                    </div>
                  )}
                  <button type="button" className="key primary" onClick={() => void lockNow()} disabled={busy || !kAmount.trim() || !kToken}>
                    {action.busy === "lock" ? "Locking…" : "Lock tokens"}
                  </button>
                </>
              )}
            </div>
          </Card>
          {status}
          <Card title="Your locks" extra={<Reload onClick={() => void loadLocks()} loading={locksLoading} />}>
            <ReadError text={locksError} onRetry={() => void loadLocks()} loading={locksLoading} />
            {!locks && !locksError && <Loading text="Reading Flap's locker…" />}
            {locks && locks.length === 0 && <p className="prHint">No locks for this account.</p>}
            {locks && locks.length > 0 && (
              <ul className="ppPositions" aria-label="Your locks" style={{ listStyle: "none", padding: 0 }}>
                {locks.map((l) => (
                  <li key={l.id} className="ppPosition">
                    <div className="ppPositionHead">
                      <b>
                        Lock #{l.id} · {l.symbol}
                      </b>
                    </div>
                    <dl className="ppRows">
                      {[
                        { label: "Still locked", value: mask(hidden, `${fmtUnits(l.locked - l.claimed, DECIMALS, 2)} ${l.symbol}`) },
                        { label: "Ready to claim", value: mask(hidden, `${fmtUnits(l.claimable, DECIMALS, 2)} ${l.symbol}`) },
                        { label: "Dividends", value: mask(hidden, `${fmtUnits(l.pendingDividends, 18, 9)} BNB`) },
                        {
                          label: "Release",
                          value:
                            l.schedule.firstBps >= 10_000
                              ? `All on ${new Date(l.schedule.start * 1000).toLocaleString()}`
                              : `${l.schedule.firstBps / 100}% on ${new Date(l.schedule.start * 1000).toLocaleDateString()}, then ${l.schedule.eachBps / 100}% every ${l.schedule.everyDays} days`,
                        },
                      ].map((r) => (
                        <div key={r.label}>
                          <dt>{r.label}</dt>
                          <dd>{r.value}</dd>
                        </div>
                      ))}
                    </dl>
                    <div className="ppPositionActions">
                      <button type="button" className="key sm" onClick={() => void lockAction("claim", l.id)} disabled={busy || l.claimable === 0n}>
                        Claim
                      </button>
                      <button type="button" className="key sm" onClick={() => void lockAction("collect", l.id)} disabled={busy || l.pendingDividends === 0n}>
                        Collect dividends
                      </button>
                      {l.transferable && (
                        <button type="button" className="key sm" onClick={() => setHandOver(handOver?.id === l.id ? null : { id: l.id, to: "" })} disabled={busy}>
                          Hand over
                        </button>
                      )}
                      <button type="button" className="key sm" onClick={() => void lockAction("renounce", l.id)} disabled={busy}>
                        Burn
                      </button>
                    </div>
                    {handOver?.id === l.id && (
                      <div className="prField">
                        <span className="prLabel">New beneficiary (links this account to that address in public)</span>
                        <div className="prAmount">
                          <input value={handOver.to} onChange={(e) => setHandOver({ id: l.id, to: e.target.value })} placeholder="0x…" aria-label="New beneficiary address" spellCheck={false} />
                          <button type="button" className="key sm prMax" onClick={() => void lockAction("transfer", l.id, handOver.to)} disabled={busy || !handOver.to.trim()}>
                            Hand over
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
