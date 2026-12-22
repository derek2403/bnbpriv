"use client";
// Venus inside SNAP!: lend and borrow on the Venus core pool (BNB testnet) from the selected sub-wallet. Get Venus's
// test USDC/USDT from its public faucet, supply, use as collateral, borrow, repay, withdraw. Health factor and
// liquidation risk stay in view, and SNAP! refuses a borrow or withdrawal that would leave health under 1.1.
// Reads and sends go through snap.protocols.get("venus"): Nym and the confirmation sheet in live mode, the demo otherwise.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Droplets, LoaderCircle, ShieldAlert } from "lucide-react";
import type { ProtocolAdapters, ProtocolPosition } from "@snap/utils/mock";
import { formatUnits } from "viem";

import {
  Alerts,
  AmountInput,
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
  type PanelProps,
} from "./shared";
import { usd } from "../../data";
import { mask } from "../../privacy";

type Venus = ProtocolAdapters["venus"];
type Account = Awaited<ReturnType<Venus["actions"]["account"]>>;
type Market = Account["markets"][number];
type Asset = Market["asset"];
type Mode = "supply" | "withdraw" | "borrow" | "repay";

const MIN_HEALTH = 1.1;
const WARN_HEALTH = 1.2;
/** BNB kept for gas when supplying BNB (as the adapter's GAS_RESERVE). */
const GAS_RESERVE = 200_000_000_000_000n;
const FAUCET_AMOUNT = 100_000_000n; // 100 test USDC or USDT (6 decimals)

const healthText = (h: number) => (Number.isFinite(h) ? h.toFixed(2) : "No debt");
const risk = (h: number) => (Number.isFinite(h) ? Math.max(0, Math.min(1, 1 / h)) : 0);
const pct = (n: number) => `${n < 0.01 && n > 0 ? "<0.01" : n.toFixed(2)}%`;
/** Plain decimal text for an amount input. */
const plainUnits = (amount: bigint, decimals: number) => formatUnits(amount, decimals);
const usdOf = (amount: bigint, m: Market) => (Number(amount) / 10 ** m.decimals) * m.priceUsd;

/** Supplied and borrowed markets as positions for the shared list. */
function positionsOf(a: Account): ProtocolPosition[] {
  const out: ProtocolPosition[] = [];
  for (const m of a.markets) {
    if (m.supplied > 0n)
      out.push({
        id: `supply-${m.asset}`,
        label: `${m.symbol} supplied`,
        kind: "lending",
        rows: [
          { label: "Supplied", value: `${fmtUnits(m.supplied, m.decimals)} ${m.symbol}` },
          { label: "Earning", value: `${pct(m.supplyApy)} APY` },
          { label: "Collateral", value: m.collateral ? `On (${Math.round(m.collateralFactor * 100)}% borrowable)` : "Off" },
        ],
        valueUsd: usdOf(m.supplied, m),
      });
    if (m.borrowed > 0n)
      out.push({
        id: `borrow-${m.asset}`,
        label: `${m.symbol} borrowed`,
        kind: "borrow",
        rows: [
          { label: "Owed", value: `${fmtUnits(m.borrowed, m.decimals)} ${m.symbol}` },
          { label: "Paying", value: `${pct(m.borrowApy)} APY` },
        ],
        valueUsd: -usdOf(m.borrowed, m),
        risk: risk(a.health),
        note: "Venus sells part of the collateral if health falls below 1",
      });
  }
  return out;
}

function alertsOf(a: Account): string[] {
  const out: string[] = [];
  if (a.shortfallUsd > 0) out.push(`Venus can liquidate this position now (short by ${usd(a.shortfallUsd)}): repay or add collateral`);
  else if (a.borrowedUsd > 0 && a.health < WARN_HEALTH) out.push(`Health ${healthText(a.health)}: repay or add collateral soon`);
  if (a.gas < GAS_RESERVE) out.push("Low on BNB for gas: fund this sub-wallet again before the next action");
  return out;
}

export default function VenusPanel({ subWallet, changed, hidden }: PanelProps) {
  const [meta, setMeta] = useState<Venus["meta"] | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const id = ++seq.current;
    setLoading(true);
    try {
      const v = await adapterOf("venus");
      setMeta(v.meta);
      const a = await v.actions.account(subWallet);
      if (id !== seq.current) return;
      setAccount(a);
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
    // Health is watched while the panel is open (nobody watches it while the app is closed).
    const t = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") void load();
    }, 30_000);
    return () => clearInterval(t);
  }, [load]);

  const action = useAction(async () => {
    changed();
    await load();
  });

  return (
    <div className="ppPanel">
      <Notes notes={meta?.notes} />
      <ErrorText text={loadError} />
      {!account && !loadError && <Loading text="Reading your Venus position…" />}
      {account && (
        <div className="ppCols">
          <div>
            <Health account={account} hidden={hidden} loading={loading} reload={() => void load()} />
            <Act account={account} subWallet={subWallet} action={action} hidden={hidden} />
          </div>
          <div>
            <MarketsCard account={account} subWallet={subWallet} action={action} hidden={hidden} />
            <Faucet account={account} subWallet={subWallet} action={action} hidden={hidden} />
          </div>
        </div>
      )}
    </div>
  );
}

type ActionHook = ReturnType<typeof useAction>;

/** Supplied, borrowed, borrow limit, health factor and liquidation point, with the positions. */
function Health({ account: a, hidden, loading, reload }: { account: Account; hidden: boolean; loading: boolean; reload: () => void }) {
  const used = a.borrowLimitUsd > 0 ? (a.borrowedUsd / a.borrowLimitUsd) * 100 : 0;
  const r = risk(a.health);
  const level = a.borrowedUsd === 0 ? "" : a.health < MIN_HEALTH ? "high" : a.health < WARN_HEALTH ? "mid" : "";
  return (
    <Card title="Your Venus position" extra={<Reload onClick={reload} loading={loading} />}>
      <Alerts alerts={alertsOf(a)} />
      <Rows
        rows={[
          { label: "Supplied", value: mask(hidden, usd(a.suppliedUsd)) },
          { label: "Borrowed", value: mask(hidden, usd(a.borrowedUsd)) },
          { label: "Borrow limit", value: mask(hidden, a.borrowLimitUsd > 0 ? `${usd(a.borrowLimitUsd)} (${used.toFixed(0)}% used)` : "None: turn on collateral to borrow") },
          {
            label: "Health factor",
            value: (
              <b className={level === "high" ? "down" : undefined} aria-label={`Health factor ${healthText(a.health)}`}>
                {healthText(a.health)}
              </b>
            ),
          },
          { label: "Liquidation", value: a.borrowedUsd > 0 ? mask(hidden, `If the debt passes ${usd(a.liquidationUsd)} (health below 1)`) : "No risk without a borrow" },
        ]}
      />
      {a.borrowedUsd > 0 && (
        <div className="ppRisk" aria-label={`Liquidation risk ${Math.round(r * 100)}%`} title="Fills up as the position nears liquidation">
          <span style={{ width: `${Math.min(100, r * 100)}%` }} className={level} />
        </div>
      )}
      <Positions positions={positionsOf(a)} hidden={hidden} title="Positions" empty="Nothing supplied or borrowed yet." />
    </Card>
  );
}

/** Every market: oracle price, rates, wallet, supplied and borrowed, and the collateral switch. */
function MarketsCard({ account: a, subWallet, action, hidden }: { account: Account; subWallet: number; action: ActionHook; hidden: boolean }) {
  const busy = action.busy !== null;
  const toggle = (m: Market) =>
    action.run(`collateral:${m.asset}`, async (opts) => (await adapterOf("venus")).actions.setCollateral(subWallet, { asset: m.asset, enabled: !m.collateral }, opts), (r) => r.detail);
  return (
    <Card title="Markets">
      <ul className="ppPositions" style={{ listStyle: "none", padding: 0, margin: 0 }}>
        {a.markets.map((m) => {
          return (
            <li key={m.asset} className="ppPosition">
              <div className="ppPositionHead">
                <b>
                  {m.symbol}
                  {m.faucet && <em className="ppTest">test</em>}
                </b>
                <span>{usd(m.priceUsd)} (Venus oracle)</span>
              </div>
              <dl className="ppRows">
                <div>
                  <dt>Supply APY</dt>
                  <dd>{pct(m.supplyApy)}</dd>
                </div>
                <div>
                  <dt>Borrow APY</dt>
                  <dd>{m.canBorrow ? pct(m.borrowApy) : "Borrowing closed on testnet"}</dd>
                </div>
                <div>
                  <dt>Collateral factor</dt>
                  <dd>
                    {Math.round(m.collateralFactor * 100)}% (liquidation at {Math.round(m.liquidationThreshold * 100)}%)
                  </dd>
                </div>
                <div>
                  <dt>In wallet</dt>
                  <dd>{mask(hidden, `${fmtUnits(m.wallet, m.decimals)} ${m.symbol}`)}</dd>
                </div>
                {m.supplied > 0n && (
                  <div>
                    <dt>Supplied</dt>
                    <dd>{mask(hidden, `${fmtUnits(m.supplied, m.decimals)} ${m.symbol}`)}</dd>
                  </div>
                )}
                {m.borrowed > 0n && (
                  <div>
                    <dt>Borrowed</dt>
                    <dd>{mask(hidden, `${fmtUnits(m.borrowed, m.decimals)} ${m.symbol}`)}</dd>
                  </div>
                )}
              </dl>
              {(m.supplied > 0n || m.collateral) && (
                <div className="ppPositionActions">
                  <button type="button" className="prGhost" onClick={() => void toggle(m)} disabled={busy} aria-pressed={m.collateral}>
                    {action.busy === `collateral:${m.asset}` ? <LoaderCircle size={14} className="prSpin" /> : null}
                    {m.collateral ? "Stop using as collateral" : "Use as collateral"}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {action.busy?.startsWith("collateral:") ? <ProgressSteps progress={action.progress} /> : null}
    </Card>
  );
}

/** Venus's public faucet for its test USDC and USDT (testnet only). */
function Faucet({ account: a, subWallet, action, hidden }: { account: Account; subWallet: number; action: ActionHook; hidden: boolean }) {
  const busy = action.busy !== null;
  const get = (asset: "USDC" | "USDT") =>
    action.run(`faucet:${asset}`, async (opts) => (await adapterOf("venus")).actions.getTestTokens(subWallet, { asset, amount: FAUCET_AMOUNT }, opts), (r) => r.detail);
  return (
    <Card title="Venus test tokens" extra={<Droplets size={16} aria-hidden />}>
      <p className="prHint">
        Venus on testnet lends its own test USDC and USDT, not the USDC the relay sent. This sub-wallet mints them itself from Venus&apos;s public faucet: free, worthless, and visible on chain.
      </p>
      <div className="ppPositionActions">
        {(["USDC", "USDT"] as const).map((s) => {
          const m = a.markets.find((x) => x.asset === s)!;
          return (
            <button key={s} type="button" className="prGhost" onClick={() => void get(s)} disabled={busy}>
              {action.busy === `faucet:${s}` ? <LoaderCircle size={14} className="prSpin" /> : null} Get 100 {s}
              <small> (have {mask(hidden, fmtUnits(m.wallet, m.decimals, 2))})</small>
            </button>
          );
        })}
      </div>
      {action.busy?.startsWith("faucet:") ? <ProgressSteps progress={action.progress} /> : null}
    </Card>
  );
}

/** Supply, withdraw, borrow, repay: one form, with the health factor before and after. */
function Act({ account: a, subWallet, action, hidden }: { account: Account; subWallet: number; action: ActionHook; hidden: boolean }) {
  const [mode, setMode] = useState<Mode>("supply");
  const [asset, setAsset] = useState<Asset>("USDC");
  const [text, setText] = useState("");
  const [maxed, setMaxed] = useState(false);
  const [collateral, setCollateral] = useState(true);
  const [adapter, setAdapter] = useState<Venus | null>(null);
  useEffect(() => {
    void adapterOf("venus").then(setAdapter);
  }, []);

  const markets = mode === "borrow" ? a.markets.filter((m) => m.borrowable) : a.markets;
  const m = markets.find((x) => x.asset === asset) ?? markets[0]!;
  useEffect(() => {
    if (m.asset !== asset) setAsset(m.asset);
  }, [m.asset, asset]);

  const max = useMemo(() => {
    if (!adapter) return 0n;
    switch (mode) {
      case "supply":
        return m.underlying ? m.wallet : m.wallet > GAS_RESERVE ? m.wallet - GAS_RESERVE : 0n;
      case "withdraw":
        return adapter.actions.maxWithdraw(a, m.asset);
      case "borrow":
        return adapter.actions.maxBorrow(a, m.asset);
      case "repay":
        return m.borrowed;
    }
  }, [adapter, mode, m, a]);

  let amount: bigint | null = null;
  let inputError = "";
  if (text) {
    try {
      amount = parseInput(text, m.decimals);
    } catch (e) {
      inputError = plain(e);
    }
  }
  // "Max" on withdraw and repay means everything (interest included), sent as 'all'.
  const all = maxed && (mode === "withdraw" ? max === m.supplied : mode === "repay") && amount === max;
  const check = adapter && amount ? adapter.actions.preview(a, { kind: mode, asset: m.asset, amount }) : null;
  // Repaying everything may mint a little interest from the faucet, so the wallet check doesn't apply to 'all'.
  const refusal = check?.refusal && !(all && mode === "repay" && m.faucet) ? check.refusal : null;

  const busy = action.busy !== null;
  const label = { supply: "Supply", withdraw: "Withdraw", borrow: "Borrow", repay: "Repay" }[mode];

  const submit = () => {
    if (!adapter || !amount || refusal) return;
    const v = adapter.actions;
    void action.run(
      `act:${mode}`,
      (opts) => {
        switch (mode) {
          case "supply":
            return v.supply(subWallet, { asset: m.asset, amount: amount!, collateral: collateral && !m.collateral }, opts);
          case "withdraw":
            return v.withdraw(subWallet, { asset: m.asset, amount: all ? "all" : amount! }, opts);
          case "borrow":
            return v.borrow(subWallet, { asset: m.asset, amount: amount! }, opts);
          case "repay":
            return v.repay(subWallet, { asset: m.asset, amount: all ? "all" : amount! }, opts);
        }
      },
      (r) => {
        setText("");
        setMaxed(false);
        return r.detail;
      },
    );
  };

  const balanceText =
    mode === "supply" || mode === "repay"
      ? `In wallet ${fmtUnits(m.wallet, m.decimals)} ${m.symbol}`
      : mode === "withdraw"
        ? `Supplied ${fmtUnits(m.supplied, m.decimals)} ${m.symbol}`
        : `Up to ${fmtUnits(max, m.decimals)} ${m.symbol}`;

  const after = check?.after;
  return (
    <Card title="Lend and borrow">
      <Segmented<Mode>
        ariaLabel="Action"
        value={mode}
        onChange={(x) => {
          setMode(x);
          setText("");
          setMaxed(false);
          action.clear();
        }}
        options={[
          { value: "supply", label: "Supply" },
          { value: "withdraw", label: "Withdraw" },
          { value: "borrow", label: "Borrow" },
          { value: "repay", label: "Repay" },
        ]}
        disabled={busy}
      />
      <Segmented<Asset>
        ariaLabel="Market"
        value={m.asset}
        onChange={(x) => {
          setAsset(x);
          setText("");
          setMaxed(false);
        }}
        options={markets.map((x) => ({ value: x.asset, label: x.symbol }))}
        disabled={busy}
      />
      <AmountInput
        value={text}
        onChange={(v) => {
          setText(v);
          setMaxed(v === plainUnits(max, m.decimals));
        }}
        symbol={m.symbol}
        balance={mask(hidden, balanceText)}
        max={max > 0n ? plainUnits(max, m.decimals) : undefined}
        disabled={busy}
        ariaLabel={`${label} amount in ${m.symbol}`}
      />
      {mode === "supply" && !m.collateral && (
        <label className="prHint">
          <input type="checkbox" checked={collateral} onChange={(e) => setCollateral(e.target.checked)} disabled={busy} /> Use as collateral (lets you borrow against it; it can then be liquidated)
        </label>
      )}
      {mode === "borrow" && a.borrowLimitUsd === 0 && <p className="prHint">Supply USDC, USDT or BNB as collateral first.</p>}
      {after && (
        <Rows
          rows={[
            {
              label: "Health factor",
              value: (
                <span>
                  {healthText(a.health)} → <b className={after.borrowedUsd > 0 && after.health < MIN_HEALTH ? "down" : undefined}>{healthText(after.health)}</b>
                </span>
              ),
            },
            { label: "Borrow limit used", value: mask(hidden, after.borrowLimitUsd > 0 ? `${((after.borrowedUsd / after.borrowLimitUsd) * 100).toFixed(0)}% of ${usd(after.borrowLimitUsd)}` : "—") },
            ...(mode === "supply" ? [{ label: "Earning", value: `${pct(m.supplyApy)} APY` }] : []),
            ...(mode === "borrow" ? [{ label: "Interest", value: `${pct(m.borrowApy)} APY, added to the debt` }] : []),
            ...(all ? [{ label: "Amount", value: mode === "repay" ? "The whole debt, with interest to the block" : "Everything supplied, with interest" }] : []),
          ]}
        />
      )}
      {inputError && <p className="prHint">{inputError}</p>}
      {refusal && (
        <div className="prError" role="alert">
          <ShieldAlert size={15} /> {refusal}
        </div>
      )}
      {!refusal && check?.warning && <p className="prHint">{check.warning}</p>}
      <button type="button" className="prPrimary" onClick={submit} disabled={busy || !amount || !!refusal || !adapter}>
        {action.busy?.startsWith("act:") ? <LoaderCircle size={15} className="prSpin" /> : null} {label}
        {amount ? ` ${fmtUnits(amount, m.decimals)} ${m.symbol}` : ""}
      </button>
      {action.busy?.startsWith("act:") ? <ProgressSteps progress={action.progress} /> : null}
      <Cancelled show={action.cancelled} />
      <ErrorText text={action.error} />
      <Notice text={action.notice} />
      <p className="prHint">Venus sees this sub-wallet&apos;s address and its whole position, like anyone on chain. Nothing links it to your main account.</p>
    </Card>
  );
}
