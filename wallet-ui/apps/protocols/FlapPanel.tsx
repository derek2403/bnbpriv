"use client";
// Flap (flap.sh) inside SNAP!: meme coins on Flap's bonding curves, bought and sold from the selected sub-wallet
// through Flap's Portal. Pay with BNB, or with USDC that PancakeSwap swaps to BNB first, all on one confirmation
// sheet. Reads and sends go through snap.protocols.get("flap"): Nym in live mode, the demo otherwise.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Search } from "lucide-react";
import type { ProtocolAdapters } from "@snap/utils/mock";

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
  parseInput,
  plain,
  useAction,
  useProtocolState,
  type PanelProps,
} from "./shared";
import { mask } from "../../privacy";

type Flap = ProtocolAdapters["flap"];
type FlapToken = Awaited<ReturnType<Flap["actions"]["tokens"]>>[number];
type Side = "buy" | "sell";
type Coin = "BNB" | "USDC";

const DECIMALS = 18;
const SLIPPAGES = [100, 500, 1500] as const;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const pct = (bps: number) => `${bps / 100}%`;
const ago = (ts?: number) => {
  if (!ts) return "";
  const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`;
};

export default function FlapPanel({ subWallet, changed, hidden }: PanelProps) {
  const { state, error: stateError, loading: stateLoading, reload } = useProtocolState("flap", subWallet, 30_000);
  const [meta, setMeta] = useState<Flap["meta"] | null>(null);
  const [tokens, setTokens] = useState<FlapToken[] | null>(null);
  const [listError, setListError] = useState("");
  const [listLoading, setListLoading] = useState(false);
  const [selected, setSelected] = useState<FlapToken | null>(null);
  const [paste, setPaste] = useState("");
  const [pasteError, setPasteError] = useState("");

  const [side, setSide] = useState<Side>("buy");
  const [pay, setPay] = useState<Coin>("USDC");
  const [receive, setReceive] = useState<Coin>("USDC");
  const [amount, setAmount] = useState("");
  const [slippage, setSlippage] = useState<number>(500);
  const [quote, setQuote] = useState<{ out: bigint; bnb: bigint } | null>(null);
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

  const held = useMemo(() => (selected && state ? (state.balances.find((b) => b.token?.toLowerCase() === selected.address.toLowerCase())?.amount ?? 0n) : 0n), [selected, state]);
  // USDC and BNB come first in the state (a meme coin could also call itself "USDC"); BNB is the native one.
  const bal = (sym: string) => state?.balances.find((b) => b.symbol === sym && (sym !== "BNB" || !b.token))?.amount ?? 0n;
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
          if (live) setQuote({ out: q.amountOut, bnb });
        } else {
          const q = await a.actions.quoteSell(selected.address, raw);
          if (live) setQuote({ out: q.amountOut, bnb: q.amountOut });
        }
      } catch (e) {
        if (live) setQuoteError(plain(e));
      }
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [selected, amount, side, pay, inDecimals]);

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
      await action.run("buy", (opts) => a.actions.buy(subWallet, { token: selected.address, pay, amount: raw, slippageBps: slippage }, opts), (r) => r.detail);
    } else {
      await action.run("sell", (opts) => a.actions.sell(subWallet, { token: selected.address, amount: raw, receive, slippageBps: slippage }, opts), (r) => r.detail);
    }
    setAmount("");
  }

  const outSymbol = side === "buy" ? (selected?.symbol ?? "") : receive === "USDC" ? "BNB, then swapped to USDC" : "BNB";
  const quoteRows = selected
    ? [
        ...(quote
          ? [
              ...(side === "buy" && pay === "USDC" ? [{ label: "Swapped to", value: `about ${fmtUnits(quote.bnb, 18, 6)} BNB on PancakeSwap` }] : []),
              { label: "Receive about", value: `${fmtUnits(quote.out, DECIMALS, side === "buy" ? 2 : 6)} ${outSymbol}` },
            ]
          : []),
        { label: "Fees", value: `Flap 1%${(side === "buy" ? selected.buyTaxBps : selected.sellTaxBps) > 0 ? ` + token tax ${pct(side === "buy" ? selected.buyTaxBps : selected.sellTaxBps)}` : ""}` },
        { label: "Slippage", value: pct(slippage) },
      ]
    : [];

  return (
    <div className="ppPanel">
      <p className="ppSummary">
        Flap sees this sub-wallet&apos;s address and every trade it makes, in public. It doesn&apos;t see you: the relay funded the sub-wallet with no on-chain link to your account.
      </p>
      <Notes notes={meta?.notes} />
      <div className="ppCols">
        <Card title="Meme coins" extra={<Reload onClick={() => void loadTokens()} loading={listLoading} />}>
          <ErrorText text={listError} />
          {!tokens && !listError && <Loading text="Reading Flap's curves…" />}
          {tokens && tokens.length === 0 && <p className="prHint">Nothing traded on Flap testnet in the last hour. Paste a token address below.</p>}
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
                        {t.stage === "curve" ? `Curve ${(t.progress * 100).toFixed(2)}%` : "On PancakeSwap"}
                        {t.buyTaxBps || t.sellTaxBps ? ` · tax ${pct(Math.max(t.buyTaxBps, t.sellTaxBps))}` : ""}
                        {t.lastActive ? ` · ${ago(t.lastActive)}` : ""}
                      </small>
                    </span>
                    <small className="prMuted" style={{ whiteSpace: "nowrap" }}>
                      {t.stage === "curve" ? `${fmtUnits(t.marketCap, 18, 2)} BNB cap` : t.marketCapUsd != null ? `$${Math.round(t.marketCapUsd).toLocaleString("en-US")} cap` : ""}
                    </small>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="prField">
            <span className="prLabel">Or paste a Flap token address</span>
            <div className="prAmount">
              <input value={paste} onChange={(e) => setPaste(e.target.value)} placeholder="0x…7777" aria-label="Flap token address" spellCheck={false} />
              <button type="button" className="prMax" onClick={() => void lookUp()} disabled={!paste.trim()} aria-label="Look up token">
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
                {selected.name} · <code>{short(selected.address)}</code> · {selected.stage === "curve" ? "on the bonding curve" : "graduated to PancakeSwap (Flap routes the trade there)"}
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
                disabled={!!action.busy}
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
                  disabled={!!action.busy}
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
                  disabled={!!action.busy}
                />
              )}
              <AmountInput
                value={amount}
                onChange={setAmount}
                symbol={inSymbol}
                label={side === "buy" ? "Pay" : "Sell"}
                balance={state ? `Balance ${mask(hidden, fmtUnits(available, inDecimals, side === "sell" ? 2 : 4))} ${inSymbol}` : undefined}
                max={side === "sell" && held > 0n ? fmtUnits(held, DECIMALS, 18).replace(/,/g, "") : undefined}
                disabled={!!action.busy}
              />
              {side === "buy" && pay === "BNB" && <p className="prHint">Keep about 0.0003 BNB for gas. With little BNB, pay with USDC instead.</p>}
              <Segmented<string>
                ariaLabel="Slippage"
                value={String(slippage)}
                onChange={(v) => setSlippage(Number(v))}
                options={SLIPPAGES.map((s) => ({ value: String(s), label: `${pct(s)} slippage` }))}
                disabled={!!action.busy}
              />
              <Rows rows={quoteRows} />
              <ErrorText text={quoteError} />
              {action.busy && <ProgressSteps progress={action.progress} />}
              <ErrorText text={action.error} />
              <Notice text={action.notice} />
              <Cancelled show={action.cancelled} />
              <button type="button" className="prPrimary" onClick={() => void submit()} disabled={!!action.busy || !amount.trim()}>
                {action.busy ? (side === "buy" ? "Buying…" : "Selling…") : side === "buy" ? `Buy ${selected.symbol}` : `Sell ${selected.symbol}`}
              </button>
              {side === "sell" && receive === "USDC" && <p className="prHint">USDC can go back to your account through the relay; BNB from a sale stays in this sub-wallet.</p>}
            </div>
          )}
        </Card>
      </div>

      <Card title="Your meme coins" extra={<Reload onClick={() => void reload()} loading={stateLoading} />}>
        <ErrorText text={stateError} />
        {!state && !stateError && <Loading />}
        {state && (
          <>
            <Alerts alerts={state.alerts} />
            <Balances balances={state.balances} hidden={hidden} />
            <Positions
              positions={state.positions}
              hidden={hidden}
              title="Holdings"
              empty="No Flap tokens in this sub-wallet yet."
              action={(p) => (
                <button
                  type="button"
                  className="prGhost"
                  onClick={() => {
                    const t = tokens?.find((x) => x.address.toLowerCase() === p.id.toLowerCase());
                    if (t) setSelected(t);
                    else void (async () => setSelected(await (await adapterOf("flap")).actions.token(p.id)))().catch(() => undefined);
                    setSide("sell");
                    setAmount("");
                  }}
                >
                  Sell
                </button>
              )}
            />
          </>
        )}
      </Card>
    </div>
  );
}
