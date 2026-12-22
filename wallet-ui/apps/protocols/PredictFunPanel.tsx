"use client";
// Predict.fun inside SNAP!: bet on Predict.fun's testnet markets from the selected sub-wallet. The sub-wallet logs in
// with a signed message, mints Predict's free test USDT, signs EIP-712 orders that Predict's book matches, and
// redeems resolved positions. Reads and sends go through snap.protocols.get("predictfun"): Nym in live mode, the
// demo otherwise. Every signature shows one confirmation sheet per action.
import { useCallback, useEffect, useMemo, useState } from "react";
import { LogIn, LogOut, Search } from "lucide-react";
import type { ProtocolAdapters, ProtocolPosition } from "@snap/utils/mock";

import {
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
  adapterOf,
  fmtUnits,
  plain,
  useAction,
  useProtocolState,
  type PanelProps,
} from "./shared";
import { mask } from "../../privacy";

type Predict = ProtocolAdapters["predictfun"];
type Market = Awaited<ReturnType<Predict["actions"]["markets"]>>["markets"][number];
type Quote = Awaited<ReturnType<Predict["actions"]["quote"]>>;
type Side = "buy" | "sell";
type Kind = "market" | "limit";

const E18 = 10n ** 18n;
const cents = (p: number | null | undefined) => (p == null ? "–" : `${Math.round(p * 1000) / 10}¢`);
const SLIPPAGES = [100, 200, 500] as const;

/** "position:<marketId>:<tokenId>" and "order:<protocol>:<id>" from the adapter's state. */
const parseId = (id: string) => id.split(":");

export default function PredictFunPanel({ subWallet, changed, hidden }: PanelProps) {
  const { state, error: stateError, loading: stateLoading, reload } = useProtocolState("predictfun", subWallet, 45_000);
  const [meta, setMeta] = useState<Predict["meta"] | null>(null);
  const [markets, setMarkets] = useState<Market[] | null>(null);
  const [listError, setListError] = useState("");
  const [listLoading, setListLoading] = useState(false);
  const [search, setSearch] = useState("");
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

  const after = useCallback(async () => {
    await reload();
    setLoggedIn(await (await adapterOf("predictfun")).actions.isLoggedIn(subWallet));
    changed();
  }, [reload, changed, subWallet]);
  const action = useAction(after);

  const loadMarkets = useCallback(async (q?: string) => {
    setListLoading(true);
    setListError("");
    try {
      const a = await adapterOf("predictfun");
      setMeta(a.meta);
      const { markets: list } = await a.actions.markets(q ? { search: q } : undefined);
      setMarkets(list);
      setSelected((cur) => (cur ? (list.find((m) => m.id === cur.id) ?? cur) : (list[0] ?? null)));
    } catch (e) {
      setListError(plain(e));
    } finally {
      setListLoading(false);
    }
  }, []);
  useEffect(() => {
    void loadMarkets();
  }, [loadMarkets]);
  useEffect(() => {
    let live = true;
    void adapterOf("predictfun")
      .then((a) => a.actions.isLoggedIn(subWallet))
      .then((v) => live && setLoggedIn(v))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [subWallet]);

  const usdt = state?.balances.find((b) => b.symbol === "USDT")?.amount ?? 0n;
  const held = useMemo(() => {
    const tokenId = selected?.outcomes[outcome]?.tokenId;
    const p = state?.positions.find((x) => x.kind === "prediction" && parseId(x.id)[2] === tokenId);
    const shares = p?.rows.find((r) => r.label === "Shares")?.value;
    return shares ? Number(shares.replace(/,/g, "")) : 0;
  }, [state, selected, outcome]);

  const input = useMemo(() => {
    if (!selected) return null;
    const n = Number(amount.replace(/,/g, ""));
    if (!amount.trim() || !Number.isFinite(n) || n <= 0) return null;
    if (kind === "limit") {
      const p = Number(price) / 100;
      if (!price.trim() || !Number.isFinite(p)) return null;
      return { marketId: selected.id, outcome, side, type: kind, price: p, shares: n, postOnly };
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

  async function submit() {
    if (!input) return;
    const a = await adapterOf("predictfun");
    const r = await action.run("order", (opts) => a.actions.placeOrder(subWallet, input, opts), (x) => x.detail);
    if (r) setAmount("");
  }

  async function mint() {
    const a = await adapterOf("predictfun");
    await action.run("mint", (opts) => a.actions.getTestUsdt(subWallet, 100n * E18, opts), (x) => x.detail);
  }

  async function login() {
    const a = await adapterOf("predictfun");
    await action.run("login", (opts) => a.actions.login(subWallet, opts), (x) => x.detail);
  }

  async function logout() {
    await (await adapterOf("predictfun")).actions.logout(subWallet);
    setLoggedIn(false);
    await reload();
  }

  async function cancel(p: ProtocolPosition) {
    const [, protocol, id] = parseId(p.id);
    const a = await adapterOf("predictfun");
    await action.run("cancel", (opts) => a.actions.cancelOrder(subWallet, { id: id!, protocol: protocol === "PREDICT" ? "PREDICT" : "LEGACY" }, opts), (x) => x.detail);
  }

  async function redeem(p: ProtocolPosition) {
    const tokenId = parseId(p.id)[2];
    const a = await adapterOf("predictfun");
    await action.run(
      "redeem",
      async (opts) => {
        const pos = (await a.actions.positions(subWallet)).find((x) => x.tokenId === tokenId);
        if (!pos) throw new Error("Predict.fun no longer lists this position");
        return a.actions.redeem(subWallet, pos, opts);
      },
      (x) => x.detail,
    );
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
  }

  const o = selected?.outcomes[outcome];
  const matchingOff = selected?.tradingStatus === "MATCHING_NOT_ENABLED";
  const quoteRows = quote
    ? [
        { label: kind === "limit" ? "Price" : "Average price", value: `${cents(Number(quote.pricePerShare) / 1e18)} per share` },
        { label: side === "buy" ? (quote.isMinAmountOut ? "Shares, at least" : "Shares") : "Shares", value: fmtUnits(side === "buy" ? quote.takerAmount : quote.makerAmount, 18, 2) },
        { label: side === "buy" ? "Pays" : "Receives at least", value: `${fmtUnits(quote.usdt, 18, 4)} test USDT` },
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

  const shown = markets ?? [];
  const busy = !!action.busy;

  return (
    <div className="ppPanel">
      <p className="ppSummary">
        Predict.fun sees this sub-wallet&apos;s address, its login, and every order, fill and position it makes. It doesn&apos;t see you: the relay funded the sub-wallet with no on-chain link to your
        account, and it mints its own test USDT from Predict&apos;s public faucet.
      </p>
      <Notes notes={meta?.notes} />
      <div className="ppCols">
        <Card title="Markets" extra={<Reload onClick={() => void loadMarkets(search.trim() || undefined)} loading={listLoading} />}>
          <div className="prField">
            <div className="prAmount">
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void loadMarkets(search.trim() || undefined)}
                placeholder="Search markets"
                aria-label="Search markets"
              />
              <button type="button" className="prMax" onClick={() => void loadMarkets(search.trim() || undefined)} aria-label="Search">
                <Search size={14} />
              </button>
            </div>
          </div>
          <ErrorText text={listError} />
          {!markets && !listError && <Loading text="Reading Predict.fun's markets…" />}
          {markets && shown.length === 0 && <p className="prHint">No open market with a price right now.</p>}
          {shown.length > 0 && (
            <ul className="prList" aria-label="Predict.fun markets" style={{ maxHeight: 380, overflowY: "auto" }}>
              {shown.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    aria-pressed={selected?.id === m.id}
                    onClick={() => {
                      setSelected(m);
                      setOutcome(0);
                      setAmount("");
                    }}
                    style={{ display: "block", width: "100%", padding: "8px 10px", borderRadius: 10, textAlign: "left", background: selected?.id === m.id ? "var(--soft)" : "transparent" }}
                  >
                    <b style={{ display: "block" }}>{m.question}</b>
                    <small className="prMuted">
                      {m.outcomes.map((x) => `${x.name} ${cents(x.bestAsk ?? x.bestBid)}`).join(" · ")}
                      {m.tradingStatus === "MATCHING_NOT_ENABLED" ? " · matching off" : ""}
                      {m.protocol === "PREDICT" ? " · new protocol" : ""}
                    </small>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Bet">
          {!selected || !o ? (
            <p className="prHint">Pick a market.</p>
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
              {(kind === "limit" || matchingOff) && (
                <AmountInput value={price} onChange={setPrice} symbol="¢" label="Price per share" disabled={busy} ariaLabel="Limit price in cents" />
              )}
              <AmountInput
                value={amount}
                onChange={setAmount}
                symbol={side === "buy" && kind === "market" && !matchingOff ? "USDT" : "shares"}
                label={side === "buy" && kind === "market" && !matchingOff ? "Spend" : "Shares"}
                balance={
                  state
                    ? side === "buy"
                      ? `Balance ${mask(hidden, fmtUnits(usdt, 18, 2))} test USDT`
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
              {usdt === 0n && side === "buy" && state && (
                <p className="prHint">This sub-wallet has no test USDT yet. Get some below: Predict&apos;s faucet is free and public.</p>
              )}
              {busy && action.busy !== "login" && <ProgressSteps progress={action.progress} />}
              <ErrorText text={action.error} />
              <Notice text={action.notice} />
              <Cancelled show={action.cancelled} />
              <button type="button" className="prPrimary" onClick={() => void submit()} disabled={busy || !input || !quote}>
                {action.busy === "order" ? "Placing…" : side === "buy" ? `Buy ${o.name}` : `Sell ${o.name}`}
              </button>
              {loggedIn === false && <p className="prHint">Your first order also logs this sub-wallet in to Predict.fun (a signed message, on the same sheet).</p>}
            </div>
          )}
        </Card>
      </div>

      <Card title="Your bets" extra={<Reload onClick={() => void reload()} loading={stateLoading} />}>
        <ErrorText text={stateError} />
        {!state && !stateError && <Loading />}
        {state && (
          <>
            <Alerts alerts={state.alerts} />
            <Balances balances={state.balances} hidden={hidden} />
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", margin: "8px 0" }}>
              <button type="button" className="prGhost" onClick={() => void mint()} disabled={busy}>
                {action.busy === "mint" ? "Getting test USDT…" : "Get 100 test USDT"}
              </button>
              {loggedIn ? (
                <button type="button" className="prGhost" onClick={() => void logout()} disabled={busy}>
                  <LogOut size={14} /> Log out of Predict.fun
                </button>
              ) : (
                <button type="button" className="prGhost" onClick={() => void login()} disabled={busy}>
                  <LogIn size={14} /> {action.busy === "login" ? "Logging in…" : "Log in to Predict.fun"}
                </button>
              )}
            </div>
            {!loggedIn && <p className="prHint">Open orders show once this sub-wallet is logged in. Positions show either way.</p>}
            <Positions
              positions={state.positions}
              hidden={hidden}
              title="Positions and open orders"
              empty="No bets from this sub-wallet yet."
              action={(p) =>
                p.kind === "order" ? (
                  <button type="button" className="prGhost" onClick={() => void cancel(p)} disabled={busy}>
                    {action.busy === "cancel" ? "Cancelling…" : "Cancel"}
                  </button>
                ) : p.rows.some((r) => r.label === "Status" && r.value.startsWith("Won")) ? (
                  <button type="button" className="prGhost" onClick={() => void redeem(p)} disabled={busy}>
                    {action.busy === "redeem" ? "Redeeming…" : "Redeem"}
                  </button>
                ) : p.rows.some((r) => r.label === "Status" && r.value === "Open") ? (
                  <button type="button" className="prGhost" onClick={() => void sellFrom(p)} disabled={busy}>
                    Sell
                  </button>
                ) : null
              }
            />
          </>
        )}
      </Card>
    </div>
  );
}
