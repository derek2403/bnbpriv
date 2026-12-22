"use client";
// PancakeSwap inside SNAP!: the sub-wallet swaps among USDC, BNB, WBNB, NVDA and TSLA on the v2 router. Quotes come
// from the router (through Nym, unbatched), every swap is one confirmation sheet (approve if needed, then swap).
import { useEffect, useMemo, useState } from "react";
import { ArrowDownUp, CircleAlert, LoaderCircle } from "lucide-react";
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
  TokenSelect,
  adapterOf,
  fmtUnits,
  parseInput,
  plain,
  useAction,
  useProtocolState,
  type PanelProps,
} from "./shared";
import { mask } from "../../privacy";

type Pancake = ProtocolAdapters["pancakeswap"];
type Quote = Awaited<ReturnType<Pancake["actions"]["quote"]>>;
type Token = Quote["from"];

const TOKENS: Token[] = ["USDC", "BNB", "WBNB", "NVDA", "TSLA"];
const DECIMALS: Record<Token, number> = { USDC: 6, BNB: 18, WBNB: 18, NVDA: 18, TSLA: 18 };
const SLIPPAGES = ["50", "100", "300"] as const;
type Slippage = (typeof SLIPPAGES)[number];
/** Same limits as the adapter (utils/src/protocols/pancakeswap.ts). */
const WARN_IMPACT_BPS = 100;
const MAX_IMPACT_BPS = 300;
const GAS_RESERVE_WEI = 300_000_000_000_000n;

const pct = (bps: number) => `${(bps / 100).toFixed(bps < 100 ? 2 : 1)}%`;
const price = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n >= 100 ? 2 : n >= 1 ? 4 : 8 });
/** Plain decimal text (no separators) for an input, cut (not rounded) to 8 decimals so Max never exceeds the balance. */
const plainDecimal = (amount: bigint, decimals: number) => {
  const s = amount.toString().padStart(decimals + 1, "0");
  const w = s.slice(0, s.length - decimals);
  const f = s.slice(s.length - decimals).slice(0, 8).replace(/0+$/, "");
  return f ? `${w}.${f}` : w;
};

export default function PancakeSwapPanel({ subWallet, wallet, changed, hidden }: PanelProps) {
  const { state, error: stateError, loading, reload } = useProtocolState("pancakeswap", subWallet, 30_000);
  const action = useAction(async () => {
    await reload();
    changed();
  });

  const [meta, setMeta] = useState<Pancake["meta"] | null>(null);
  const [from, setFrom] = useState<Token>("USDC");
  const [to, setTo] = useState<Token>("BNB");
  const [amount, setAmount] = useState("");
  const [slippage, setSlippage] = useState<Slippage>("100");
  const [unlimited, setUnlimited] = useState(false);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [quoteError, setQuoteError] = useState("");

  useEffect(() => {
    void adapterOf("pancakeswap").then((a) => setMeta(a.meta));
  }, []);

  const balanceOf = (t: Token) => state?.balances.find((b) => b.symbol === t)?.amount;
  const fromBalance = balanceOf(from);
  const options = useMemo(
    () =>
      TOKENS.map((t) => {
        const b = state?.balances.find((x) => x.symbol === t);
        return { value: t, label: t, hint: b ? mask(hidden, fmtUnits(b.amount, b.decimals)) : undefined };
      }),
    [state, hidden],
  );

  // The Max amount (for BNB: less what the adapter keeps for network fees).
  const maxText = fromBalance === undefined ? undefined : (() => {
    const m = from === "BNB" ? (fromBalance > GAS_RESERVE_WEI ? fromBalance - GAS_RESERVE_WEI : 0n) : fromBalance;
    return m > 0n ? plainDecimal(m, DECIMALS[from]) : undefined;
  })();

  // A fresh quote shortly after the amount, tokens or slippage change.
  let parsed: bigint | null = null;
  let inputError = "";
  if (amount.trim()) {
    try {
      parsed = parseInput(amount, DECIMALS[from]);
    } catch (e) {
      inputError = plain(e);
    }
  }
  useEffect(() => {
    setQuote(null);
    setQuoteError("");
    if (parsed === null) return;
    const ctl = new AbortController();
    setQuoting(true);
    const t = setTimeout(() => {
      void adapterOf("pancakeswap")
        .then((a) => a.actions.quote(subWallet, { from, to, amountIn: parsed!, slippageBps: Number(slippage) }, ctl.signal))
        .then((q) => !ctl.signal.aborted && setQuote(q))
        .catch((e) => !ctl.signal.aborted && setQuoteError(plain(e)))
        .finally(() => !ctl.signal.aborted && setQuoting(false));
    }, 500);
    return () => {
      ctl.abort();
      clearTimeout(t);
      setQuoting(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subWallet, from, to, parsed?.toString(), slippage]);

  const pickFrom = (t: Token) => {
    if (t === to) setTo(from);
    setFrom(t);
    setAmount("");
  };
  const pickTo = (t: Token) => {
    if (t === from) setFrom(to);
    setTo(t);
  };
  const flip = () => {
    setFrom(to);
    setTo(from);
    setAmount("");
  };

  const wrap = quote ? !quote.path : (from === "BNB" && to === "WBNB") || (from === "WBNB" && to === "BNB");
  const tooBig = quote ? quote.impactBps >= MAX_IMPACT_BPS : false;
  const canSwap = !!quote && quote.enough && !tooBig && !action.busy && !quoting;

  const swap = () => {
    if (parsed === null) return;
    void action.run(
      "swap",
      async (opts) => (await adapterOf("pancakeswap")).actions.swap(subWallet, { from, to, amountIn: parsed!, slippageBps: Number(slippage), approveUnlimited: unlimited, walletLabel: wallet.label }, opts),
      (r) => {
        setAmount("");
        return r.detail;
      },
    );
  };

  const rows = quote
    ? [
        { label: wrap ? "You receive" : "You receive about", value: `${fmtUnits(quote.amountOut, DECIMALS[to], 6)} ${to}` },
        ...(wrap
          ? []
          : [
              { label: "At least", value: `${fmtUnits(quote.minOut, DECIMALS[to], 6)} ${to}` },
              { label: "Price", value: `1 ${from} = ${price(quote.price)} ${to}` },
              {
                label: "Price impact",
                value: (
                  <span style={quote.impactBps >= WARN_IMPACT_BPS ? { color: "var(--red, #d33)" } : undefined}>
                    {pct(quote.impactBps)}
                  </span>
                ),
              },
              { label: "Route", value: quote.route.join(" → ") },
              { label: "Pool fee", value: `0.25%${quote.route.length > 2 ? " per hop" : ""}` },
            ]),
        ...(quote.needsApproval ? [{ label: "First", value: `Allow the router to use ${unlimited ? "any amount of" : "this"} ${from}` }] : []),
      ]
    : [];

  return (
    <div className="ppPanel">
      <div className="ppCols">
        <Card title={wrap ? (from === "BNB" ? "Wrap BNB" : "Unwrap WBNB") : "Swap"}>
          <div className="prForm">
            <AmountInput
              label="You pay"
              value={amount}
              onChange={(v) => {
                action.clear();
                setAmount(v);
              }}
              balance={fromBalance !== undefined ? `Balance ${mask(hidden, fmtUnits(fromBalance, DECIMALS[from]))} ${from}` : undefined}
              max={maxText}
              disabled={!!action.busy}
              ariaLabel={`Amount of ${from} to pay`}
              token={<TokenSelect compact ariaLabel="Token to pay" value={from} options={options} onChange={(v) => pickFrom(v as Token)} />}
            />
            <div style={{ display: "flex", justifyContent: "center" }}>
              <button type="button" className="prIcon" onClick={flip} aria-label="Swap the two tokens" disabled={!!action.busy}>
                <ArrowDownUp size={16} />
              </button>
            </div>
            <div className="prField">
              <span className="prLabel">
                You receive
                {balanceOf(to) !== undefined && <em>{`Balance ${mask(hidden, fmtUnits(balanceOf(to)!, DECIMALS[to]))} ${to}`}</em>}
              </span>
              <div className="prAmount">
                <input readOnly tabIndex={-1} aria-label={`Estimated ${to} received`} placeholder="0.00" value={quote ? plainDecimal(quote.amountOut, DECIMALS[to]) : ""} />
                <TokenSelect compact ariaLabel="Token to receive" value={to} options={options} onChange={(v) => pickTo(v as Token)} />
              </div>
            </div>

            {!wrap && (
              <div className="prField">
                <span className="prLabel">Slippage</span>
                <Segmented<Slippage>
                  ariaLabel="Slippage"
                  value={slippage}
                  onChange={setSlippage}
                  disabled={!!action.busy}
                  options={SLIPPAGES.map((s) => ({ value: s, label: `${Number(s) / 100}%` }))}
                />
              </div>
            )}

            {inputError && amount.trim() && <p className="prHint">{inputError}</p>}
            {quoting && (
              <p className="prHint" role="status">
                <LoaderCircle size={13} className="prSpin" /> Getting a quote from PancakeSwap…
              </p>
            )}
            <ErrorText text={quoteError} />
            {quote && <Rows rows={rows} />}
            {quote?.warnings.map((w) => (
              <p key={w} className="prHint" role="alert">
                <CircleAlert size={13} /> {w}
              </p>
            ))}
            {quote && !quote.enough && <ErrorText text={from === "BNB" ? "Not enough BNB once the network-fee reserve is kept." : `This sub-wallet doesn't hold that much ${from}.`} />}

            {quote?.needsApproval && (
              <label className="prHint" style={{ display: "flex", gap: 8, alignItems: "center", cursor: "pointer" }}>
                <input type="checkbox" checked={unlimited} onChange={(e) => setUnlimited(e.target.checked)} disabled={!!action.busy} />
                Allow {from} once for all future swaps (unlimited; you can revoke it in Approvals)
              </label>
            )}

            {action.busy === "swap" ? (
              <ProgressSteps progress={action.progress} />
            ) : (
              <button type="button" className="prPrimary" onClick={swap} disabled={!canSwap}>
                {wrap ? (from === "BNB" ? "Wrap" : "Unwrap") : quote?.needsApproval ? `Allow ${from} and swap` : "Swap"}
              </button>
            )}
            <Cancelled show={action.cancelled} />
            <ErrorText text={action.error} />
            <Notice text={action.notice} />
            <p className="prHint">
              The swap is public at this sub-wallet&apos;s address: PancakeSwap and anyone reading the chain see the tokens and
              amounts. Nothing links the sub-wallet to you, since the relay funded it.
            </p>
          </div>
        </Card>

        <Card title="This sub-wallet" extra={<Reload onClick={() => void reload()} loading={loading} />}>
          <ErrorText text={stateError} />
          {!state && !stateError && <Loading />}
          {state && (
            <>
              <Alerts alerts={state.alerts} />
              <Balances balances={state.balances} hidden={hidden} />
              <Positions positions={state.positions} hidden={hidden} title="Holdings" empty="Nothing here yet. Fund this sub-wallet with USDC." />
            </>
          )}
        </Card>
      </div>
      <Notes notes={meta?.notes} />
    </div>
  );
}
