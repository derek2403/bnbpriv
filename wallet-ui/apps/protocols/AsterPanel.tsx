"use client";
// Aster perpetual futures on Aster's testnet, from the selected sub-wallet. Setup is two signatures on one sheet
// (approve a trading key, claim the faucet's free test margin); after that the trading key signs each order, and
// each order still asks on the confirmation sheet first. Every request goes through snap.protocols (Nym in live mode).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Eye, LoaderCircle } from "lucide-react";
import type { ProtocolAdapters, ProtocolPosition } from "@snap/utils/mock";

import { usd } from "../../data";
import { mask } from "../../privacy";
import {
  AmountInput,
  Alerts,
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
  adapterOf,
  plain,
  useAction,
  type PanelProps,
} from "./shared";

type Actions = ProtocolAdapters["aster"]["actions"];
type Account = Awaited<ReturnType<Actions["account"]>>;
type Market = Awaited<ReturnType<Actions["markets"]>>[number];
type Seen = Awaited<ReturnType<Actions["seen"]>>;
type Side = "long" | "short";
type Kind = "market" | "limit";

const LEVERAGES = ["1", "2", "5", "10", "20"] as const;
const POLL_MS = 15_000;

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const price = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n >= 100 ? 2 : n >= 1 ? 4 : 6 });
const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const decimalsOf = (step: string) => {
  const s = step.replace(/0+$/, "");
  const i = s.indexOf(".");
  return i < 0 ? 0 : s.length - i - 1;
};

export default function AsterPanel({ subWallet, changed, hidden }: PanelProps) {
  const [account, setAccount] = useState<Account | null>(null);
  const [markets, setMarkets] = useState<Market[]>([]);
  const [meta, setMeta] = useState<ProtocolAdapters["aster"]["meta"] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const id = ++seq.current;
    setLoading(true);
    try {
      const aster = await adapterOf("aster");
      const [a, m] = await Promise.all([aster.actions.account(subWallet), aster.actions.markets()]);
      if (id !== seq.current) return;
      setMeta(aster.meta);
      setAccount(a);
      setMarkets(m);
      setLoadError("");
    } catch (e) {
      if (id === seq.current) setLoadError(plain(e));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [subWallet]);

  useEffect(() => {
    setAccount(null);
    setLoadError("");
    void load();
    const t = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") void load();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [load]);

  const action = useAction(async () => {
    await load();
    changed();
  });

  return (
    <>
      <Card title="Aster perps" extra={<Reload onClick={() => void load()} loading={loading} />}>
        <p className="prHint">{meta?.summary ?? "Trade perpetual futures on Aster's testnet from this sub-wallet"}</p>
        <ErrorText text={loadError} />
        {!account && !loadError && <Loading text="Reading this sub-wallet's Aster account…" />}
        {account && (account.agentApproved ? <Margin account={account} action={action} hidden={hidden} subWallet={subWallet} /> : <Setup account={account} action={action} subWallet={subWallet} />)}
        <Notes notes={meta?.notes} />
      </Card>

      {account?.agentApproved && markets.length > 0 && <Ticket markets={markets} account={account} action={action} subWallet={subWallet} hidden={hidden} />}

      {account?.agentApproved && <Book account={account} action={action} subWallet={subWallet} hidden={hidden} />}

      {account && <WhatAsterSees subWallet={subWallet} refreshKey={account.at} />}
    </>
  );
}

type ActionHook = ReturnType<typeof useAction>;

/** No trading key yet: one sheet approves it and claims the faucet (or only approves, when the faucet is on cooldown). */
function Setup({ account, action, subWallet }: { account: Account; action: ActionHook; subWallet: number }) {
  const cooldown = account.faucet && !account.faucet.usdt && !account.faucet.aster;
  const busy = action.busy !== null;
  const start = () =>
    action.run(
      "setup",
      async (opts) => (await adapterOf("aster")).actions.claimMargin(subWallet, opts),
      (r) => r.detail,
    );
  return (
    <div className="prForm">
      <Rows
        rows={[
          { label: "Step 1", value: "Approve a trading key for this sub-wallet (perps only, no withdrawals)" },
          { label: "Step 2", value: "Claim 1,000 free test USDT and 1,000 test ASTER from Aster's faucet" },
          { label: "Cost", value: "No gas: both are signatures, on one confirmation sheet" },
        ]}
      />
      {account.accountOpen && <p className="prHint">This sub-wallet already has an Aster account. Approving this device's trading key reconnects it.</p>}
      {cooldown && account.faucet?.nextAt && <p className="prHint">The faucet opens again at {clock(account.faucet.nextAt)}. You can approve the key now.</p>}
      <button type="button" className="prPrimary" onClick={() => void start()} disabled={busy}>
        {action.busy === "setup" ? <LoaderCircle size={15} className="prSpin" /> : null}
        {cooldown ? "Approve trading key" : "Get test margin"}
      </button>
      {action.busy === "setup" && <ProgressSteps progress={action.progress} />}
      <ErrorText text={action.error} />
      <Notice text={action.notice} />
      <Cancelled show={action.cancelled} />
    </div>
  );
}

function Margin({ account, action, hidden, subWallet }: { account: Account; action: ActionHook; hidden: boolean; subWallet: number }) {
  const f = account.faucet;
  const claimable = !!f && f.enabled && (f.usdt > 0 || f.aster > 0);
  const pnl = account.positions.reduce((s, p) => s + p.pnl, 0);
  const claim = () => action.run("claim", async (opts) => (await adapterOf("aster")).actions.claimMargin(subWallet, opts), (r) => r.detail);
  return (
    <>
      <Alerts alerts={account.positions.filter((p) => p.liquidationPrice && Math.abs(p.markPrice - p.liquidationPrice) / p.markPrice < 0.05).map((p) => `${p.symbol} ${p.side} is within 5% of liquidation`)} />
      <Rows
        rows={[
          ...account.balances.map((b) => ({ label: `${b.asset} at Aster (test)`, value: mask(hidden, b.balance.toLocaleString("en-US", { maximumFractionDigits: 2 })) })),
          { label: "Free for new orders", value: mask(hidden, usd(account.availableUsd)) },
          ...(account.positions.length ? [{ label: "Open profit and loss", value: mask(hidden, `${pnl >= 0 ? "+" : "−"}${usd(Math.abs(pnl))}`) }] : []),
          { label: "Trading key", value: short(account.agent) },
        ]}
      />
      <div className="prForm">
        {claimable ? (
          <button type="button" className="prGhost" onClick={() => void claim()} disabled={action.busy !== null}>
            {action.busy === "claim" ? <LoaderCircle size={15} className="prSpin" /> : null}
            Claim {f!.usdt.toLocaleString("en-US")} test USDT
          </button>
        ) : (
          f?.nextAt && <p className="prHint">Next faucet claim at {clock(f.nextAt)}.</p>
        )}
        {action.busy === "claim" && <ProgressSteps progress={action.progress} />}
      </div>
    </>
  );
}

/** The order ticket: market, side, type, order value in USDT, limit price, leverage. */
function Ticket({ markets, account, action, subWallet, hidden }: { markets: Market[]; account: Account; action: ActionHook; subWallet: number; hidden: boolean }) {
  const [symbol, setSymbol] = useState(() => markets.find((m) => m.symbol === "ETHUSDT")?.symbol ?? markets[0]!.symbol);
  const [side, setSide] = useState<Side>("long");
  const [kind, setKind] = useState<Kind>("market");
  const [value, setValue] = useState("20");
  const [limit, setLimit] = useState("");
  const [leverage, setLeverage] = useState<(typeof LEVERAGES)[number]>("5");
  const m = markets.find((x) => x.symbol === symbol) ?? markets[0]!;
  const current = account.positions.find((p) => p.symbol === m.symbol);

  // A fresh limit price near the mark whenever the market or type changes.
  useEffect(() => {
    if (kind === "limit") setLimit(m.markPrice.toFixed(decimalsOf(m.tickSize)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, kind]);

  const check = useMemo(() => {
    const v = Number(value.replace(/,/g, ""));
    const p = kind === "limit" ? Number(limit.replace(/,/g, "")) : m.markPrice;
    if (!(v > 0)) return { error: "Enter an order value" };
    if (!(p > 0)) return { error: "Enter a limit price" };
    if (kind === "limit" && Math.abs(p / m.markPrice - 1) > m.priceBand) return { error: `Limit price must be within ${Math.round(m.priceBand * 100)}% of the mark price` };
    const st = Number(m.stepSize);
    const qty = Math.floor(v / p / st + 1e-9) * st;
    const notional = qty * p;
    if (qty < m.minQty || notional < m.minNotional) return { error: `Smallest order: ${m.minNotional} USDT and ${m.minQty} ${m.base}` };
    const margin = notional / Number(leverage);
    if (margin > account.availableUsd) return { error: "Not enough free margin. Claim more test USDT or lower the size." };
    return { qty: qty.toFixed(decimalsOf(m.stepSize)), price: p, notional, margin };
  }, [value, limit, kind, leverage, m, account.availableUsd]);

  const busy = action.busy !== null;
  const submit = () => {
    if (!("qty" in check)) return;
    void action.run(
      "order",
      async (opts) =>
        (await adapterOf("aster")).actions.placeOrder(
          subWallet,
          { symbol: m.symbol, side, type: kind, quantity: check.qty, price: kind === "limit" ? limit.replace(/,/g, "") : undefined, leverage: Number(leverage) },
          opts,
        ),
      (r) => r.detail,
    );
  };

  return (
    <Card title="New order">
      <div className="prForm">
        <TokenSelect
          ariaLabel="Market"
          value={m.symbol}
          onChange={setSymbol}
          options={markets.map((x) => ({ value: x.symbol, label: `${x.base}-PERP`, hint: price(x.markPrice) }))}
        />
        <Rows
          rows={[
            { label: "Mark price", value: `${price(m.markPrice)} (testnet)` },
            { label: "Funding", value: `${(m.fundingRate * 100).toFixed(4)}% per 8 h` },
            ...(current ? [{ label: "Your position", value: mask(hidden, `${current.side} ${current.size} ${m.base}`) }] : []),
          ]}
        />
        <Segmented<Side> ariaLabel="Side" value={side} onChange={setSide} disabled={busy} options={[{ value: "long", label: "Long" }, { value: "short", label: "Short" }]} />
        <Segmented<Kind> ariaLabel="Order type" value={kind} onChange={setKind} disabled={busy} options={[{ value: "market", label: "Market" }, { value: "limit", label: "Limit" }]} />
        <AmountInput label="Order value" symbol="USDT" value={value} onChange={setValue} disabled={busy} balance={`Free ${mask(hidden, usd(account.availableUsd))}`} />
        {kind === "limit" && <AmountInput label="Limit price" symbol="USDT" value={limit} onChange={setLimit} disabled={busy} />}
        <Segmented<(typeof LEVERAGES)[number]> ariaLabel="Leverage" value={leverage} onChange={setLeverage} disabled={busy} options={LEVERAGES.map((l) => ({ value: l, label: `${l}x` }))} />
        {"qty" in check ? (
          <Rows
            rows={[
              { label: "Size", value: `${check.qty} ${m.base}` },
              { label: "Price", value: kind === "limit" ? `Limit ${price(check.price!)}` : `Market, about ${price(check.price!)}` },
              { label: "Margin", value: mask(hidden, usd(check.margin!)) },
              { label: "Network fee", value: "None: the trading key signs, nothing goes on BNB Chain" },
            ]}
          />
        ) : (
          <p className="prHint">{check.error}</p>
        )}
        <button type="button" className="prPrimary" onClick={submit} disabled={busy || !("qty" in check)}>
          {action.busy === "order" ? <LoaderCircle size={15} className="prSpin" /> : null}
          {side === "long" ? "Long" : "Short"} {m.base}
        </button>
        {action.busy === "order" && <ProgressSteps progress={action.progress} />}
        <ErrorText text={action.busy === null ? action.error : ""} />
        <Notice text={action.notice} />
        <Cancelled show={action.cancelled} />
      </div>
    </Card>
  );
}

/** Positions and open orders as the shared Positions list shows them. */
function bookRows(a: Account): ProtocolPosition[] {
  const base = (symbol: string) => symbol.replace(/USDT$/, "");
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
        { label: "Liquidation", value: p.liquidationPrice ? price(p.liquidationPrice) : "None at this margin" },
      ],
      valueUsd: p.notional,
      pnlUsd: p.pnl,
      risk: p.liquidationPrice ? Math.min(1, Math.max(0, 1 - Math.abs(p.markPrice - p.liquidationPrice) / p.markPrice)) : 0,
    })),
    ...a.orders.map((o): ProtocolPosition => ({
      id: `order:${o.orderId}`,
      label: `${base(o.symbol)}-PERP ${o.side} limit`,
      kind: "order",
      rows: [
        { label: "Size", value: `${o.quantity} ${base(o.symbol)}${o.filled ? ` (${o.filled} filled)` : ""}` },
        { label: "Price", value: price(o.price) },
        ...(o.reduceOnly ? [{ label: "Reduce only", value: "Yes" }] : []),
      ],
      valueUsd: o.price * o.quantity,
    })),
  ];
}

/** Positions and open orders, with Close and Cancel. */
function Book({ account, action, subWallet, hidden }: { account: Account; action: ActionHook; subWallet: number; hidden: boolean }) {
  const rows = useMemo(() => bookRows(account), [account]);
  const busy = action.busy !== null;
  const close = (symbol: string) => action.run(`close:${symbol}`, async (opts) => (await adapterOf("aster")).actions.closePosition(subWallet, symbol, opts), (r) => r.detail);
  const cancel = (symbol: string, id: string) => action.run(`cancel:${id}`, async (opts) => (await adapterOf("aster")).actions.cancelOrder(subWallet, symbol, id, opts), (r) => r.detail);
  const button = (p: ProtocolPosition) => {
    if (p.kind === "perp") {
      const symbol = p.id.split(":")[0]!;
      return (
        <button type="button" className="prGhost" onClick={() => void close(symbol)} disabled={busy}>
          {action.busy === `close:${symbol}` ? <LoaderCircle size={14} className="prSpin" /> : null} Close at market
        </button>
      );
    }
    if (p.kind === "order") {
      const id = p.id.replace(/^order:/, "");
      const o = account.orders.find((x) => x.orderId === id);
      if (!o) return null;
      return (
        <button type="button" className="prGhost" onClick={() => void cancel(o.symbol, id)} disabled={busy}>
          {action.busy === `cancel:${id}` ? <LoaderCircle size={14} className="prSpin" /> : null} Cancel
        </button>
      );
    }
    return null;
  };
  return (
    <Card title="Positions and orders">
      <Positions positions={rows} hidden={hidden} empty="No positions or open orders." title="On Aster" action={button} />
      {action.busy?.startsWith("close:") || action.busy?.startsWith("cancel:") ? <ProgressSteps progress={action.progress} /> : null}
    </Card>
  );
}

/** What Aster can see of this sub-wallet, and the requests it received this session. */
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
