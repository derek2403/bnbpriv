"use client";
// Predict.fun inside SNAP!: bet on Predict.fun's testnet markets from the selected account. The account logs in
// with a signed message, mints Predict's free test USDT, signs EIP-712 orders that Predict's book matches, splits,
// merges and converts shares, and redeems resolved positions. Reads and sends go through
// snap.protocols.get("predictfun") (the demo outside live mode). Live: the markets, a market's details, book and chart
// name nobody and load direct in Balanced, on their own; the account's balances, positions, orders, login and history go
// through Nym, and a failure there shows in "Your bets" with a Retry, never blanking the markets. Every action shows one
// confirmation sheet.
//
// The page is the "Weekly forecasts" strip and the market cards (PredictMarkets.tsx). A card's buttons open the bet
// ticket in a dialog, with the market's chart, book and share actions folded below it; "Your bets" is a dialog too.
import { useCallback, useEffect, useMemo, useState } from "react";
import { LogIn, LogOut, Search, SlidersHorizontal, Star } from "lucide-react";
import { MAIN_ACCOUNT, type ProtocolAdapters, type ProtocolPosition } from "@snap/utils/mock";

import {
  Alerts,
  AmountInput,
  Balances,
  holdingsOf,
  Cancelled,
  Card,
  ErrorText,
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
  parseInput,
  plain,
  useAction,
  useProtocolState,
  Freshness,
  type PanelProps,
} from "./shared";
import { mask } from "../../privacy";
import Dialog from "../../Dialog";
import { clearLinkedMarket, linkedMarket, onLinkedMarket } from "../marketLinks";
import { CardSkeletons, groupMarkets, groupOfCategory, MarketCard, useStars, WeeklyForecasts, type Category, type Group, type Market } from "./PredictMarkets";

type Predict = ProtocolAdapters["predictfun"];
type Actions = Predict["actions"];
type Quote = Awaited<ReturnType<Actions["quote"]>>;
type Info = Awaited<ReturnType<Actions["marketInfo"]>>;
type Book = Awaited<ReturnType<Actions["orderbook"]>>;
type History = Awaited<ReturnType<Actions["history"]>>;
type Trade = Awaited<ReturnType<Actions["trades"]>>[number];
type Activity = Awaited<ReturnType<Actions["activity"]>>[number];
type Side = "buy" | "sell";
type Kind = "market" | "limit";
type ShareOp = "split" | "merge" | "convert" | "sets";
type SetOp = "SPLIT_YES_SET" | "MERGE_YES_SET" | "SPLIT_NO_SET" | "MERGE_NO_SET";
type Period = History["period"];
type Log = "trades" | "activity" | "pnl";

const E18 = 10n ** 18n;
const cents = (p: number | null | undefined) => (p == null ? "–" : `${Math.round(p * 1000) / 10}¢`);
const SLIPPAGES = [100, 200, 500] as const;
const SORTS = [
  { value: "VOLUME_TOTAL_DESC", label: "Most traded" },
  { value: "VOLUME_24H_DESC", label: "Most traded today" },
  { value: "CHANCE_24H_CHANGE_DESC", label: "Biggest movers" },
] as const;
const SET_LABELS: Record<SetOp, string> = {
  SPLIT_YES_SET: "Split a Yes set",
  MERGE_YES_SET: "Merge a Yes set",
  SPLIT_NO_SET: "Split a No set",
  MERGE_NO_SET: "Merge a No set",
};
const when = (ms: number) => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const usdt = (n: number) => `${n < 0 ? "−" : ""}${Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 2 })} test USDT`;

/** "position:<marketId>:<tokenId>" and "order:<protocol>:<id>:<hash>" from the adapter's state. */
const parseId = (id: string) => id.split(":");

/** The first outcome's chance over time, as a small line. */
function Sparkline({ points, label }: { points: { t: number; chance: number }[]; label: string }) {
  if (points.length < 2) return <p className="prHint">No price history yet.</p>;
  const w = 280;
  const h = 56;
  const t0 = points[0]!.t;
  const t1 = points[points.length - 1]!.t || t0 + 1;
  const xy = points.map((p) => `${(((p.t - t0) / Math.max(1, t1 - t0)) * w).toFixed(1)},${(h - p.chance * h).toFixed(1)}`).join(" ");
  const first = points[0]!.chance;
  const last = points[points.length - 1]!.chance;
  return (
    <figure style={{ margin: "6px 0" }} aria-label={label}>
      <svg viewBox={`0 0 ${w} ${h}`} width="100%" height={h} preserveAspectRatio="none" role="img" aria-label={`${label}: from ${cents(first)} to ${cents(last)}`}>
        <polyline points={xy} fill="none" stroke="currentColor" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
      </svg>
      <figcaption className="prMuted" style={{ fontSize: 12 }}>
        {cents(first)} → {cents(last)}
      </figcaption>
    </figure>
  );
}

/** One outcome's order book: asks above (best last), bids below (best first). */
function BookView({ book, outcome }: { book: Book; outcome: string }) {
  const asks = book.asks.slice(0, 6).reverse();
  const bids = book.bids.slice(0, 6);
  if (!asks.length && !bids.length) return <p className="prHint">Nobody is quoting {outcome} right now.</p>;
  const row = (p: number, q: number, side: "ask" | "bid", i: number) => (
    <tr key={`${side}${i}`}>
      <td style={{ color: side === "ask" ? "var(--down, #d33)" : "var(--up, #1a7f37)" }}>{cents(p)}</td>
      <td style={{ textAlign: "right" }}>{q.toLocaleString("en-US", { maximumFractionDigits: 2 })}</td>
    </tr>
  );
  return (
    <table className="ppTable" aria-label={`Order book for ${outcome}`} style={{ width: "100%", minWidth: 0 }}>
      <thead>
        <tr>
          <th>Price</th>
          <th style={{ textAlign: "right" }}>Shares</th>
        </tr>
      </thead>
      <tbody>
        {asks.map(([p, q], i) => row(p, q, "ask", i))}
        {asks.length > 0 && bids.length > 0 && (
          <tr aria-hidden>
            <td colSpan={2} className="prMuted" style={{ fontSize: 12 }}>
              spread {cents(asks[asks.length - 1]![0] - bids[0]![0])}
            </td>
          </tr>
        )}
        {bids.map(([p, q], i) => row(p, q, "bid", i))}
      </tbody>
    </table>
  );
}

export default function PredictFunPanel({ subWallet, wallet, changed, hidden, mode = "private" }: PanelProps) {
  const { state, error: stateError, loading: stateLoading, reload, stale, savedAt } = useProtocolState("predictfun", subWallet, 45_000);
  const [meta, setMeta] = useState<Predict["meta"] | null>(null);
  const [markets, setMarkets] = useState<Market[] | null>(null);
  const [listError, setListError] = useState("");
  const [listLoading, setListLoading] = useState(false);
  const [searchFallback, setSearchFallback] = useState(false);
  const [search, setSearch] = useState("");
  const [topic, setTopic] = useState("");
  const [cursor, setCursor] = useState<string | undefined>();
  const [tools, setTools] = useState<"search" | "sort" | null>(null);
  const [onlyStarred, setOnlyStarred] = useState(false);
  const { stars, toggle: toggleStar } = useStars();
  // Categories read by slug: a shared link's, and starred ones the list doesn't hold (null: nothing in it trades).
  const [extra, setExtra] = useState<Record<string, Group | null>>({});
  const [linked, setLinked] = useState<string | null>(null);
  const [linkError, setLinkError] = useState("");
  const [dialog, setDialog] = useState<"bet" | "bets" | null>(null);
  const [sort, setSort] = useState<string>("VOLUME_TOTAL_DESC");
  const [selected, setSelected] = useState<Market | null>(null);
  const [loggedIn, setLoggedIn] = useState<boolean | null>(null);

  const [outcome, setOutcome] = useState(0);
  const [side, setSide] = useState<Side>("buy");
  const [kind, setKind] = useState<Kind>("market");
  const [amount, setAmount] = useState("");
  const [price, setPrice] = useState("");
  const [postOnly, setPostOnly] = useState(false);
  const [slippage, setSlippage] = useState<number>(200);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState("");

  const [info, setInfo] = useState<Info | null>(null);
  const [book, setBook] = useState<Book | null>(null);
  const [period, setPeriod] = useState<Period>("30d");
  const [history, setHistory] = useState<History | null>(null);
  const [detailError, setDetailError] = useState("");

  const [shareOp, setShareOp] = useState<ShareOp>("split");
  const [shareAmount, setShareAmount] = useState("");
  const [category, setCategory] = useState<Category | null>(null);
  const [picked, setPicked] = useState<number[]>([]);
  const [setOp, setSetOp] = useState<SetOp>("MERGE_YES_SET");

  const [signed, setSigned] = useState<string[]>([]);
  const [exclusion, setExclusion] = useState<{ active: boolean; pending: boolean } | null>(null);
  const [profile, setProfile] = useState<Awaited<ReturnType<Actions["profile"]>>>(null);
  const [log, setLog] = useState<Log | null>(null);
  const [trades, setTrades] = useState<Trade[] | null>(null);
  const [activity, setActivity] = useState<Activity[] | null>(null);
  const [pnl, setPnl] = useState<{ t: number; pnl: number }[] | null>(null);
  const [logError, setLogError] = useState("");

  const refreshAccount = useCallback(async () => {
    const a = await adapterOf("predictfun");
    setLoggedIn(await a.actions.isLoggedIn(subWallet));
    setSigned(await a.actions.signedOrders(subWallet).catch(() => []));
    setExclusion(await a.actions.selfExclusion(subWallet).catch(() => null));
  }, [subWallet]);

  const after = useCallback(async () => {
    await reload();
    await refreshAccount();
    changed();
  }, [reload, changed, refreshAccount]);
  const action = useAction(after);

  const loadMarkets = useCallback(
    async (q?: string, after?: string) => {
      setListLoading(true);
      setListError("");
      try {
        const a = await adapterOf("predictfun");
        setMeta(a.meta);
        const r = await a.actions.markets({ ...(q ? { search: q } : {}), ...(after ? { cursor: after } : {}), sort: sort as "VOLUME_TOTAL_DESC" });
        setMarkets((cur) => (after && cur ? [...cur, ...r.markets.filter((m) => !cur.some((c) => c.id === m.id))] : r.markets));
        setCursor(r.cursor);
        setSearchFallback(!!r.searchFallback);
        setSelected((cur) => (cur ? (r.markets.find((m) => m.id === cur.id) ?? cur) : null));
      } catch (e) {
        setListError(plain(e));
      } finally {
        setListLoading(false);
      }
    },
    [sort],
  );
  useEffect(() => {
    void loadMarkets(search.trim() || undefined);
    // Search runs on Enter; the sort reloads at once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadMarkets]);

  const groups = useMemo(() => groupMarkets(markets ?? []), [markets]);
  const topics = useMemo(() => {
    const count = new Map<string, number>();
    for (const g of groups) for (const t of g.tags) count.set(t, (count.get(t) ?? 0) + 1);
    return [...count].sort((x, y) => y[1] - x[1]).map(([t]) => t).slice(0, 14);
  }, [groups]);

  // A new list may not have the topic that was picked.
  const activeTopic = topics.includes(topic) ? topic : "";

  const readGroup = useCallback(async (slug: string) => {
    const g = groupOfCategory(await (await adapterOf("predictfun")).actions.category(slug));
    setExtra((x) => ({ ...x, [slug]: g }));
    return g;
  }, []);
  // A shared link (/#predict=<slug>): its market comes first in the grid, outlined.
  useEffect(() => {
    let live = true;
    const show = () => {
      const slug = linkedMarket();
      if (!slug) return;
      setLinkError("");
      void readGroup(slug).then(
        (g) => {
          if (!live) return;
          clearLinkedMarket();
          if (g) setLinked(slug);
          else setLinkError("The market from this link isn't trading right now.");
        },
        (e) => {
          if (!live) return;
          clearLinkedMarket();
          setLinkError(`Couldn't open the market from this link: ${plain(e)}`);
        },
      );
    };
    show();
    const off = onLinkedMarket(show);
    return () => {
      live = false;
      off();
    };
  }, [readGroup]);
  // Starred markets the loaded list doesn't hold are read when the stars are shown.
  useEffect(() => {
    if (!onlyStarred || !markets) return;
    let live = true;
    void (async () => {
      for (const slug of stars) {
        if (!live) return;
        if (!(slug in extra) && !groups.some((g) => g.slug === slug)) await readGroup(slug).catch(() => live && setExtra((x) => ({ ...x, [slug]: null })));
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlyStarred, markets, stars, readGroup]);

  const openBet = (m: Market, i = 0) => {
    action.clear();
    setSelected(m);
    setOutcome(i);
    setSide("buy");
    setAmount("");
    setDialog("bet");
  };
  useEffect(() => {
    let live = true;
    void refreshAccount().catch(() => undefined);
    void adapterOf("predictfun")
      .then((a) => a.actions.profile(subWallet))
      .then((p) => live && setProfile(p))
      .catch(() => undefined);
    setLog(null);
    setTrades(null);
    setActivity(null);
    setPnl(null);
    return () => {
      live = false;
    };
  }, [subWallet, refreshAccount]);

  // The selected market's details, book and price history (address-free reads).
  const loadDetails = useCallback(async () => {
    if (!selected) return;
    setDetailError("");
    try {
      const a = await adapterOf("predictfun");
      const [i, b] = await Promise.all([a.actions.marketInfo(selected.id), a.actions.orderbook(selected.id, outcome)]);
      setInfo(i);
      setBook(b);
    } catch (e) {
      setDetailError(plain(e));
    }
  }, [selected, outcome]);
  useEffect(() => {
    setInfo(null);
    setBook(null);
    void loadDetails();
  }, [loadDetails]);
  useEffect(() => {
    if (!selected) return;
    let live = true;
    setHistory(null);
    void adapterOf("predictfun")
      .then((a) => a.actions.history(selected.id, period))
      .then((h) => live && setHistory(h))
      .catch(() => live && setHistory({ period, points: [] }));
    return () => {
      live = false;
    };
  }, [selected, period]);
  // A neg-risk market's category, for converts and sets.
  useEffect(() => {
    setCategory(null);
    setPicked(selected ? [selected.id] : []);
    if (!selected?.isNegRisk) return;
    let live = true;
    void adapterOf("predictfun")
      .then((a) => a.actions.category(selected.categorySlug))
      .then((c) => live && setCategory(c))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [selected]);

  const usdtBalance = state?.balances.find((b) => b.symbol === "USDT")?.amount ?? 0n;
  const sharesOf = useCallback(
    (tokenId?: string) => {
      const p = state?.positions.find((x) => x.kind === "prediction" && parseId(x.id)[2] === tokenId);
      const shares = p?.rows.find((r) => r.label === "Shares")?.value;
      return shares ? Number(shares.replace(/,/g, "")) : 0;
    },
    [state],
  );
  const held = sharesOf(selected?.outcomes[outcome]?.tokenId);

  const input = useMemo(() => {
    if (!selected) return null;
    const n = Number(amount.replace(/,/g, ""));
    if (!amount.trim() || !Number.isFinite(n) || n <= 0) return null;
    if (kind === "limit" || selected.tradingStatus === "MATCHING_NOT_ENABLED") {
      const p = Number(price) / 100;
      if (!price.trim() || !Number.isFinite(p)) return null;
      return { marketId: selected.id, outcome, side, type: "limit" as const, price: p, shares: n, postOnly: postOnly || selected.tradingStatus === "MATCHING_NOT_ENABLED" };
    }
    return side === "buy"
      ? { marketId: selected.id, outcome, side, type: kind, spend: n, slippageBps: slippage }
      : { marketId: selected.id, outcome, side, type: kind, shares: n, slippageBps: slippage };
  }, [selected, amount, price, kind, side, outcome, postOnly, slippage]);

  // A live quote while typing (debounced): the amounts the order will sign.
  useEffect(() => {
    setQuote(null);
    setQuoteError("");
    if (!input) return;
    let live = true;
    const t = setTimeout(async () => {
      try {
        const q = await (await adapterOf("predictfun")).actions.quote(input);
        if (live) setQuote(q);
      } catch (e) {
        if (live) setQuoteError(plain(e));
      }
    }, 500);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [input]);

  const run = async <T extends { detail?: string },>(name: string, fn: (a: Predict, opts: Parameters<Actions["login"]>[1] & object) => Promise<T>) => {
    const a = await adapterOf("predictfun");
    const r = await action.run(name, (opts) => fn(a, opts), (x) => x.detail);
    if (r) void loadDetails();
    return r;
  };

  async function submit() {
    if (!input) return;
    const r = await run("order", (a, opts) => a.actions.placeOrder(subWallet, input, opts));
    if (r) setAmount("");
  }

  async function shares() {
    if (!selected) return;
    let wei: bigint;
    try {
      wei = parseInput(shareAmount, 18);
    } catch {
      action.setError("Enter an amount");
      return;
    }
    if (wei <= 0n) return action.setError("Enter an amount");
    const r =
      shareOp === "split"
        ? await run("shares", (a, opts) => a.actions.split(subWallet, { marketId: selected.id, amount: wei }, opts))
        : shareOp === "merge"
          ? await run("shares", (a, opts) => a.actions.merge(subWallet, { marketId: selected.id, amount: wei }, opts))
          : shareOp === "convert"
            ? await run("shares", (a, opts) => a.actions.convert(subWallet, { categorySlug: selected.categorySlug, marketIds: picked, amount: wei }, opts))
            : await run("shares", (a, opts) => a.actions.setOperation(subWallet, { categorySlug: selected.categorySlug, op: setOp, amount: wei }, opts));
    if (r) setShareAmount("");
  }

  async function logout() {
    await (await adapterOf("predictfun")).actions.logout(subWallet);
    setLoggedIn(false);
    await reload();
  }

  const orderOf = (p: ProtocolPosition) => {
    const [, protocol, id, hash] = parseId(p.id);
    return { id: id!, hash: hash as `0x${string}`, protocol: protocol === "PREDICT" ? ("PREDICT" as const) : ("LEGACY" as const) };
  };

  async function redeem(p: ProtocolPosition) {
    const tokenId = parseId(p.id)[2];
    await run("redeem", async (a, opts) => {
      const pos = (await a.actions.positions(subWallet)).find((x) => x.tokenId === tokenId);
      if (!pos) throw new Error("Predict.fun no longer lists this position");
      return a.actions.redeem(subWallet, pos, opts);
    });
  }

  async function sellFrom(p: ProtocolPosition) {
    const [, marketId, tokenId] = parseId(p.id);
    let m = markets?.find((x) => String(x.id) === marketId);
    if (!m) m = await (await adapterOf("predictfun")).actions.market(Number(marketId)).catch(() => undefined);
    if (!m) return;
    setSelected(m);
    setOutcome(Math.max(0, m.outcomes.findIndex((o) => o.tokenId === tokenId)));
    setSide("sell");
    setAmount("");
    setDialog("bet");
  }

  async function openLog(which: Log) {
    setLog(which);
    setLogError("");
    try {
      const a = await adapterOf("predictfun");
      if (which === "trades") setTrades(await a.actions.trades(subWallet));
      else if (which === "activity") setActivity(await a.actions.activity(subWallet));
      else setPnl(await a.actions.pnl(subWallet, "all"));
    } catch (e) {
      setLogError(plain(e));
    }
  }

  const o = selected?.outcomes[outcome];
  const matchingOff = selected?.tradingStatus === "MATCHING_NOT_ENABLED";
  const tradable = selected?.tradingStatus === "OPEN" || matchingOff;
  // Predict.fun's new-protocol Exchange checks a maker that has code with ERC-1271 only, and the account code SNAP! gives
  // an account (EIP-7702, with its first transaction) has none: its orders there could never fill, and the adapter
  // refuses them (predictfun.ts PREDICT_DELEGATED_OK). Said up front instead of after a sheet.
  const accountBlocked = subWallet !== MAIN_ACCOUNT && selected?.protocol === "PREDICT";
  const quoteRows = quote
    ? [
        { label: kind === "limit" || matchingOff ? "Price" : "Average price", value: `${cents(Number(quote.pricePerShare) / 1e18)} per share` },
        { label: side === "buy" ? (quote.isMinAmountOut ? "Shares, at least" : "Shares") : "Shares", value: fmtUnits(side === "buy" ? quote.takerAmount : quote.makerAmount, 18, 2) },
        { label: side === "buy" ? "Pays" : "Receives at least", value: `${fmtUnits(quote.usdt, 18, 4)} test USDT` },
        ...(quote.type === "market" ? [{ label: "Price impact", value: `${(quote.priceImpact * 100).toFixed(1)}% (most allowed 10%)` }] : []),
        {
          label: "Fee",
          value:
            quote.market.protocol === "LEGACY"
              ? `${quote.market.feeRateBps / 100}% when it takes from the book (in shares on a buy); none when it rests`
              : `up to ${fmtUnits(quote.maxFee, 18, 4)} test USDT on top`,
        },
        ...(side === "buy" ? [{ label: "Pays out", value: `${fmtUnits(quote.takerAmount, 18, 2)} test USDT if ${o?.name} wins` }] : []),
      ]
    : [];

  const linkedGroup = linked ? extra[linked] : null;
  const starredGroups = stars.map((slug) => groups.find((g) => g.slug === slug) ?? extra[slug]).filter((g): g is Group => !!g);
  const cards = onlyStarred ? starredGroups : [...(linkedGroup ? [linkedGroup] : []), ...groups.filter((g) => g.slug !== linkedGroup?.slug && (!activeTopic || g.tags.includes(activeTopic)))];
  const busy = !!action.busy;
  const orders = state?.positions.filter((p) => p.kind === "order") ?? [];
  const wonAny = state?.positions.some((p) => p.rows.some((r) => r.label === "Status" && r.value.startsWith("Won"))) ?? false;
  const legacyOrders = orders.filter((p) => orderOf(p).protocol === "LEGACY");
  const yesName = selected?.outcomes[0]?.name ?? "Yes";
  const noName = selected?.outcomes[1]?.name ?? "No";
  const mergeMost = selected ? Math.min(sharesOf(selected.outcomes[0]?.tokenId), sharesOf(selected.outcomes[1]?.tokenId)) : 0;
  const shareOps: { value: ShareOp; label: string }[] = [
    { value: "split", label: "Split" },
    { value: "merge", label: "Merge" },
    ...(selected?.isNegRisk ? [{ value: "convert" as const, label: "Convert" }] : []),
    ...(selected?.isNegRisk && selected.protocol === "PREDICT" ? [{ value: "sets" as const, label: "Sets" }] : []),
  ];
  const totalPnl = state?.positions.reduce((s, p) => {
    const v = p.rows.find((r) => r.label === "Profit and loss")?.value;
    if (!v) return s;
    const x = Number(v.replace(/[^\d.]/g, ""));
    return s + (v.startsWith("−") ? -x : x);
  }, 0);

  const feedback = (
    <>
      <ErrorText text={action.error} />
      <Notice text={action.notice} hashes={action.hashes} />
      <Cancelled show={action.cancelled} />
      {busy && action.busy !== "order" && action.busy !== "login" && <ProgressSteps progress={action.progress} />}
    </>
  );

  return (
    <div className="ppPanel">
      {mode === "main" ? (
        <p className="ppSummary">
          Predict.fun sees your main address, its login, and every order, fill and position, in public. Your main address mints its own test USDT
          from Predict&apos;s public faucet.
        </p>
      ) : (
        <p className="ppSummary">
          Predict.fun sees this account&apos;s address, its login, and every order, fill, split, merge and position it makes. It doesn&apos;t see you: the relay funded the account with no
          on-chain link to your main account, and it mints its own test USDT from Predict&apos;s public faucet.
        </p>
      )}
      <Notes notes={meta?.notes} mainNotes={meta?.mainNotes} mode={mode} />
      <WeeklyForecasts groups={groups} pick={(m) => openBet(m)} />

      <section className="pfMarkets" aria-label="All markets">
        <div className="pfBar">
          <h3>All markets</h3>
          <button
            type="button"
            className="key sm"
            onClick={() => {
              action.clear();
              setDialog("bets");
            }}
          >
            Your bets
          </button>
          <button type="button" className="key sm icon" aria-label="Search markets" aria-expanded={tools === "search"} onClick={() => setTools((t) => (t === "search" ? null : "search"))}>
            <Search size={18} />
          </button>
          <button type="button" className="key sm icon" aria-label="Sort markets" aria-expanded={tools === "sort"} onClick={() => setTools((t) => (t === "sort" ? null : "sort"))}>
            <SlidersHorizontal size={18} />
          </button>
          <button type="button" className="key sm icon" aria-label="Starred markets" aria-pressed={onlyStarred} onClick={() => setOnlyStarred((x) => !x)}>
            <Star size={18} fill={onlyStarred ? "currentColor" : "none"} />
          </button>
          <Reload onClick={() => void loadMarkets(search.trim() || undefined)} loading={listLoading} />
        </div>
        {tools === "search" && (
          <div className="prAmount">
            <input
              autoFocus
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void loadMarkets(search.trim() || undefined)}
              placeholder="Search markets"
              aria-label="Search for a market"
            />
            <button type="button" className="key sm prMax" onClick={() => void loadMarkets(search.trim() || undefined)}>
              Search
            </button>
          </div>
        )}
        {tools === "sort" && <Segmented<string> ariaLabel="Sort" value={sort} onChange={setSort} options={SORTS.map((x) => ({ value: x.value, label: x.label }))} />}
        {!onlyStarred && topics.length > 0 && (
          <div className="pfTopics" role="radiogroup" aria-label="Topic">
            {["", ...topics].map((t) => (
              <button key={t} type="button" role="radio" aria-checked={activeTopic === t} onClick={() => setTopic(t)}>
                {t || "All"}
              </button>
            ))}
          </div>
        )}
        {searchFallback && <p className="prHint">Predict.fun&apos;s search is down on testnet, so these are its most traded markets that match.</p>}
        <ErrorText text={linkError} />
        <ReadError text={listError} onRetry={() => void loadMarkets(search.trim() || undefined)} loading={listLoading} />
        {!markets && !listError && <CardSkeletons />}
        {markets && cards.length === 0 && <p className="prHint">{onlyStarred ? "No starred market is trading. Star a market to keep it here." : "No open market with a price right now."}</p>}
        {cards.length > 0 && (
          <ul className="pfGrid" aria-label="Predict.fun markets">
            {cards.map((g) => (
              <MarketCard key={g.slug} group={g} starred={stars.includes(g.slug)} toggleStar={() => toggleStar(g.slug)} pick={openBet} linked={g.slug === linked} />
            ))}
          </ul>
        )}
        {cursor && !onlyStarred && cards.length > 0 && (
          <button type="button" className="key sm pfLoadMore" onClick={() => void loadMarkets(search.trim() || undefined, cursor)} disabled={listLoading}>
            {listLoading ? "Loading…" : "Show more markets"}
          </button>
        )}
      </section>

      {dialog === "bet" && selected && (
        <Dialog title="Place a bet" close={() => setDialog(null)}>
          <div className="pfDialog">
        <Card title="Bet">
          {!selected || !o ? (
            <p className="prHint">Pick a market.</p>
          ) : !tradable ? (
            <p className="prHint">
              <b>{selected.question}</b>
              <br />
              {info?.resolution.summary ?? "This market is not trading."} Your shares in it can be redeemed below once it resolves.
            </p>
          ) : (
            <div className="prForm">
              <p className="prHint">
                <b>{selected.question}</b>
                <br />
                Best bid {cents(o.bestBid)} · best ask {cents(o.bestAsk)} · {selected.feeRateBps / 100}% taker fee
              </p>
              <Segmented<string>
                ariaLabel="Outcome"
                value={String(outcome)}
                onChange={(v) => {
                  setOutcome(Number(v));
                  setAmount("");
                }}
                options={selected.outcomes.map((x, i) => ({ value: String(i), label: `${x.name} ${cents(x.bestAsk)}` }))}
                disabled={busy}
              />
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
              <Segmented<Kind>
                ariaLabel="Order type"
                value={matchingOff ? "limit" : kind}
                onChange={setKind}
                options={[
                  { value: "market", label: "At market" },
                  { value: "limit", label: "Limit" },
                ]}
                disabled={busy || matchingOff}
              />
              {(kind === "limit" || matchingOff) && <AmountInput value={price} onChange={setPrice} symbol="¢" label="Price per share" disabled={busy} ariaLabel="Limit price in cents" />}
              <AmountInput
                value={amount}
                onChange={setAmount}
                symbol={side === "buy" && kind === "market" && !matchingOff ? "USDT" : "shares"}
                label={side === "buy" && kind === "market" && !matchingOff ? "Spend" : "Shares"}
                balance={
                  state
                    ? side === "buy"
                      ? `Balance ${mask(hidden, fmtUnits(usdtBalance, 18, 2))} test USDT`
                      : `Holding ${mask(hidden, held.toLocaleString("en-US", { maximumFractionDigits: 2 }))} ${o.name}`
                    : undefined
                }
                max={side === "sell" && held > 0 ? String(Math.floor(held * 100) / 100) : undefined}
                disabled={busy}
              />
              {kind === "market" && !matchingOff ? (
                <Segmented<string>
                  ariaLabel="Slippage"
                  value={String(slippage)}
                  onChange={(v) => setSlippage(Number(v))}
                  options={SLIPPAGES.map((s) => ({ value: String(s), label: `${s / 100}% slippage` }))}
                  disabled={busy}
                />
              ) : (
                <label className="prHint" style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input type="checkbox" checked={postOnly || matchingOff} onChange={(e) => setPostOnly(e.target.checked)} disabled={busy || matchingOff} />
                  Post only: rest on the book, never take (no fee){matchingOff ? ". Required while this market's matching is off" : ""}
                </label>
              )}
              <Rows rows={quoteRows} />
              <ErrorText text={quoteError} />
              {usdtBalance === 0n && side === "buy" && state && (
                <div className="ppNeed">
                  <span>This account has no test USDT yet. Predict&apos;s faucet is free and public.</span>
                  <button type="button" className="key sm" onClick={() => void run("mint", (a, opts) => a.actions.getTestUsdt(subWallet, 100n * E18, opts))} disabled={busy}>
                    {action.busy === "mint" ? "Getting test USDT…" : "Get 100 test USDT"}
                  </button>
                </div>
              )}
              {accountBlocked && (
                <p className="prHint" role="note">
                  Orders on Predict.fun&apos;s new markets can&apos;t be placed from a SNAP! account yet: Predict.fun can&apos;t check signatures from accounts running SNAP!&apos;s account code (it gets it with its first transaction). Use a legacy market from this account, or your main account.
                </p>
              )}
              {busy && action.busy === "order" && <ProgressSteps progress={action.progress} />}
              <button type="button" className="key primary" onClick={() => void submit()} disabled={busy || !input || !quote || accountBlocked}>
                {action.busy === "order" ? "Placing…" : side === "buy" ? `Buy ${o.name}` : `Sell ${o.name}`}
              </button>
              {loggedIn === false && <p className="prHint">Your first order also logs this account in to Predict.fun (a signed message, on the same sheet).</p>}
            </div>
          )}
        </Card>
            {feedback}
            <details>
              <summary>Chart and order book</summary>
          <Card title="Market" extra={<Reload onClick={() => void loadDetails()} />}>
            <ReadError text={detailError} onRetry={() => void loadDetails()} />
            {!info && !detailError && <Loading />}
            {info && (
              <>
                <p className="prHint">
                  <b>{info.resolution.summary}</b>
                </p>
                <Rows
                  rows={[
                    ...(info.stats ? [{ label: "Volume", value: `$${(info.stats.volumeTotalUsd ?? 0).toLocaleString("en-US")} (today $${(info.stats.volume24hUsd ?? 0).toLocaleString("en-US")})` }] : []),
                    ...(info.stats?.liquidityUsd != null ? [{ label: "Liquidity", value: `$${info.stats.liquidityUsd.toLocaleString("en-US")}` }] : []),
                    ...(info.lastSale ? [{ label: "Last trade", value: `${info.lastSale.outcome} at ${cents(info.lastSale.price)}` }] : []),
                    { label: "Protocol", value: selected.protocol === "PREDICT" ? "Predict.fun's new protocol" : "Legacy exchange" },
                  ]}
                />
                {info.resolution.steps.length > 0 && (
                  <ol aria-label="Resolution steps" style={{ margin: "6px 0", paddingLeft: 18, fontSize: 13 }}>
                    {info.resolution.steps.map((s, i) => (
                      <li key={i}>
                        {s.label} <span className="prMuted">· {when(Date.parse(s.at))}</span>
                      </li>
                    ))}
                  </ol>
                )}
                {info.updates.map((u, i) => (
                  <p key={i} className="prHint">
                    Note from Predict.fun: {u.content}
                  </p>
                ))}
              </>
            )}
            <Segmented<Period>
              ariaLabel="Chart period"
              value={period}
              onChange={setPeriod}
              options={[
                { value: "1d", label: "1D" },
                { value: "7d", label: "1W" },
                { value: "30d", label: "1M" },
                { value: "all", label: "All" },
              ]}
            />
            {history ? <Sparkline points={history.points} label={`Chance of ${yesName}`} /> : <Loading />}
          </Card>
          <Card title="Order book">
            {o && <p className="prHint">{o.name}: Predict.fun keeps one book; the other outcome&apos;s prices are 1 minus these.</p>}
            {book && o ? <BookView book={book} outcome={o.name} /> : <Loading />}
          </Card>
            </details>
            {selected.status !== "RESOLVED" && (
              <details>
                <summary>Split, merge and convert shares</summary>
        <Card title="Shares">
          <Segmented<ShareOp> ariaLabel="Share action" value={shareOp} onChange={setShareOp} options={shareOps} disabled={busy} />
          <p className="prHint">
            {shareOp === "split"
              ? `Turn test USDT into the same number of ${yesName} and ${noName} shares (1 USDT → 1 + 1). Free of trading fees.${selected.protocol === "PREDICT" ? " On the new protocol only allowlisted wallets may split." : ""}`
              : shareOp === "merge"
                ? `Turn equal ${yesName} and ${noName} shares back into test USDT (1 + 1 → 1 USDT), before the market resolves. You can merge up to ${mergeMost.toLocaleString("en-US", { maximumFractionDigits: 2 })}.`
                : shareOp === "convert"
                  ? selected.protocol === "PREDICT"
                    ? "Turn No shares of this market into Yes shares of every other market of the category. No USDT moves."
                    : "Turn No shares of the markets you pick into Yes shares of every other market, plus test USDT for each picked market after the first."
                  : "Set operations span every market of the category."}
          </p>
          {shareOp === "convert" && category && (
            <fieldset style={{ border: 0, padding: 0, margin: "4px 0" }}>
              <legend className="prLabel">No shares to convert{selected.protocol === "PREDICT" ? " (one market)" : ""}</legend>
              {category.markets.map((m) => (
                <label key={m.id} className="prHint" style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input
                    type={selected.protocol === "PREDICT" ? "radio" : "checkbox"}
                    name="pf-convert"
                    checked={picked.includes(m.id)}
                    onChange={(e) => setPicked((cur) => (selected.protocol === "PREDICT" ? [m.id] : e.target.checked ? [...cur, m.id] : cur.filter((x) => x !== m.id)))}
                    disabled={busy}
                  />
                  {m.title} <span className="prMuted">· holding {mask(hidden, sharesOf(m.outcomes[1]?.tokenId).toLocaleString("en-US", { maximumFractionDigits: 2 }))} No</span>
                </label>
              ))}
            </fieldset>
          )}
          {shareOp === "sets" && (
            <TokenSelect ariaLabel="Set operation" value={setOp} onChange={(v) => setSetOp(v as SetOp)} options={(Object.keys(SET_LABELS) as SetOp[]).map((k) => ({ value: k, label: SET_LABELS[k] }))} />
          )}
          <AmountInput
            value={shareAmount}
            onChange={setShareAmount}
            symbol={shareOp === "split" || (shareOp === "sets" && setOp.startsWith("SPLIT")) ? "USDT" : "shares"}
            label={shareOp === "split" ? "Split" : shareOp === "merge" ? "Merge" : shareOp === "convert" ? "Convert" : "Amount"}
            max={shareOp === "merge" && mergeMost > 0 ? String(Math.floor(mergeMost * 100) / 100) : undefined}
            disabled={busy}
          />
          <button type="button" className="key primary" onClick={() => void shares()} disabled={busy || !shareAmount.trim() || (shareOp === "convert" && picked.length === 0)}>
            {action.busy === "shares" ? "Working…" : shareOp === "split" ? "Split" : shareOp === "merge" ? "Merge" : shareOp === "convert" ? "Convert" : SET_LABELS[setOp]}
          </button>
        </Card>
              </details>
            )}
          </div>
        </Dialog>
      )}
      {dialog === "bets" && (
        <Dialog title="Your bets" close={() => setDialog(null)}>
          <div className="pfDialog">
            {feedback}
      <Card title="Your bets" extra={<><Freshness stale={stale} loading={stateLoading} savedAt={savedAt} /><Reload onClick={() => void reload()} loading={stateLoading} /></>}>
        <ReadError text={stateError} onRetry={() => void reload()} loading={stateLoading} />
        {!state && !stateError && <Loading />}
        {state && (
          <>
            <Alerts alerts={state.alerts} onRetry={() => void reload()} loading={stateLoading} />
            <Balances balances={holdingsOf(wallet, state.balances)} hidden={hidden} wallet={wallet} />
            {profile && (
              <p className="prHint">
                Predict.fun knows this account as <b>{profile.name ?? "an unnamed account"}</b>
                {totalPnl !== undefined && totalPnl !== 0 ? ` · open positions ${mask(hidden, usdt(totalPnl))}` : ""}
              </p>
            )}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", margin: "8px 0" }}>
              <button type="button" className="key sm" onClick={() => void run("mint", (a, opts) => a.actions.getTestUsdt(subWallet, 100n * E18, opts))} disabled={busy}>
                {action.busy === "mint" ? "Getting test USDT…" : "Get 100 test USDT"}
              </button>
              {loggedIn ? (
                <button type="button" className="key sm" onClick={() => void logout()} disabled={busy}>
                  <LogOut size={14} /> Log out of Predict.fun
                </button>
              ) : (
                <button type="button" className="key sm" onClick={() => void run("login", (a, opts) => a.actions.login(subWallet, opts))} disabled={busy}>
                  <LogIn size={14} /> {action.busy === "login" ? "Logging in…" : "Log in to Predict.fun"}
                </button>
              )}
              {wonAny && (
                <button type="button" className="key sm" onClick={() => void run("redeemAll", (a, opts) => a.actions.redeemAll(subWallet, opts))} disabled={busy}>
                  {action.busy === "redeemAll" ? "Redeeming…" : "Redeem everything that won"}
                </button>
              )}
              {orders.length > 1 && (
                <button type="button" className="key sm" onClick={() => void run("cancelAll", (a, opts) => a.actions.cancelOrders(subWallet, orders.map(orderOf), opts))} disabled={busy}>
                  {action.busy === "cancelAll" ? "Cancelling…" : "Cancel all orders"}
                </button>
              )}
              {legacyOrders.length > 0 && (
                <button type="button" className="key sm" onClick={() => void run("nonce", (a, opts) => a.actions.cancelAllLegacyOnChain(subWallet, opts))} disabled={busy}>
                  {action.busy === "nonce" ? "Cancelling…" : "Cancel every legacy order on-chain"}
                </button>
              )}
            </div>
            {!loggedIn && <p className="prHint">Open orders show once this account is logged in. Positions show either way.</p>}
            <Positions
              positions={state.positions}
              hidden={hidden}
              title="Positions and open orders"
              empty="No bets from this account yet."
              action={(p) =>
                p.kind === "order" ? (
                  <>
                    <button type="button" className="key sm" onClick={() => void run("cancel", (a, opts) => a.actions.cancelOrder(subWallet, orderOf(p), opts))} disabled={busy}>
                      {action.busy === "cancel" ? "Cancelling…" : "Cancel"}
                    </button>
                    {signed.includes(orderOf(p).hash) && (
                      <button type="button" className="key sm" onClick={() => void run("cancelChain", (a, opts) => a.actions.cancelOnChain(subWallet, [orderOf(p).hash], opts))} disabled={busy} title="Makes its signature unusable for good; one transaction, with a small network fee">
                        {action.busy === "cancelChain" ? "Cancelling…" : "Cancel on-chain"}
                      </button>
                    )}
                  </>
                ) : p.rows.some((r) => r.label === "Status" && r.value.startsWith("Won")) ? (
                  <button type="button" className="key sm" onClick={() => void redeem(p)} disabled={busy}>
                    {action.busy === "redeem" ? "Redeeming…" : "Redeem"}
                  </button>
                ) : p.rows.some((r) => r.label === "Status" && r.value === "Open") ? (
                  <button type="button" className="key sm" onClick={() => void sellFrom(p)} disabled={busy}>
                    Sell
                  </button>
                ) : null
              }
            />
            {exclusion && (
              <div style={{ marginTop: 10 }}>
                <p className="prHint">
                  {exclusion.active
                    ? "Self-excluded: none of this account's orders on Predict.fun's new protocol can fill."
                    : exclusion.pending
                      ? "Self-exclusion starts in a few blocks."
                      : "Want a break? A self-exclusion on Predict.fun's Exchange stops this account's orders on its new protocol from filling, until you lift it."}
                </p>
                <button
                  type="button"
                  className="key sm"
                  onClick={() => void run("exclude", (a, opts) => (exclusion.active || exclusion.pending ? a.actions.cancelSelfExclusion(subWallet, opts) : a.actions.selfExclude(subWallet, opts)))}
                  disabled={busy}
                >
                  {exclusion.active || exclusion.pending ? "Lift the self-exclusion" : "Self-exclude this account"}
                </button>
              </div>
            )}
          </>
        )}
      </Card>
            <details>
              <summary>History</summary>
      <Card title="History">
        <p className="prHint">Read from Predict.fun on request: each read names this account only.</p>
        <Segmented<string>
          ariaLabel="History"
          value={log ?? ""}
          onChange={(v) => void openLog(v as Log)}
          options={[
            { value: "trades", label: "Trades" },
            { value: "activity", label: "Activity" },
            { value: "pnl", label: "Profit and loss" },
          ]}
        />
        <ReadError text={logError} onRetry={() => log && void openLog(log)} />
        {log === "trades" &&
          (!trades ? (
            <Loading />
          ) : trades.length === 0 ? (
            <p className="prHint">No fills yet.</p>
          ) : (
            <ul className="prList" aria-label="Trades" style={{ maxHeight: 300, overflowY: "auto" }}>
              {trades.map((t, i) => (
                <li key={i} className="prHint">
                  <b>
                    {t.side === "buy" ? "Bought" : "Sold"} {mask(hidden, t.shares.toLocaleString("en-US", { maximumFractionDigits: 2 }))} {t.outcome ?? ""} at {cents(t.price)}
                  </b>{" "}
                  ({t.role}, fee {mask(hidden, `${t.fee.amount.toLocaleString("en-US", { maximumFractionDigits: 4 })} ${t.fee.in === "shares" ? "shares" : "test USDT"}`)})
                  <br />
                  <span className="prMuted">
                    {t.question} · {when(t.at)}
                  </span>
                </li>
              ))}
            </ul>
          ))}
        {log === "activity" &&
          (!activity ? (
            <Loading />
          ) : activity.length === 0 ? (
            <p className="prHint">Nothing yet.</p>
          ) : (
            <ul className="prList" aria-label="Activity" style={{ maxHeight: 300, overflowY: "auto" }}>
              {activity.map((a, i) => (
                <li key={i} className="prHint">
                  <b>{mask(hidden, a.label)}</b>
                  <br />
                  <span className="prMuted">
                    {a.question ? `${a.question} · ` : ""}
                    {when(a.at)}
                  </span>
                </li>
              ))}
              {!loggedIn && <li className="prHint">Log in to see order events too.</li>}
            </ul>
          ))}
        {log === "pnl" &&
          (!pnl ? (
            <Loading />
          ) : pnl.length === 0 ? (
            <p className="prHint">Predict.fun has no profit-and-loss history for this account yet (it updates as positions close).</p>
          ) : (
            <p className="prHint">
              Profit and loss so far: <b>{mask(hidden, usdt(pnl[pnl.length - 1]!.pnl))}</b> (Predict.fun counts it in USD; here it is test USDT)
            </p>
          ))}
      </Card>
            </details>
          </div>
        </Dialog>
      )}
    </div>
  );
}
