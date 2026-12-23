"use client";
// Venus inside SNAP!: the core pool and three isolated pools (DeFi, GameFi, Liquid Staked BNB) on BNB testnet, from the
// selected account. Get Venus's test tokens, supply (also BNB, and WBNB wrapped from BNB), use as collateral, borrow,
// repay, withdraw, supply or repay for another address. Health factor, liquidation prices and the 1.1 floor stay in
// view. E-mode, rewards, VAI, vaults, Prime, governance and interest history live in VenusMore.tsx.
// Reads and sends go through snap.protocols.get("venus"): the confirmation sheet in live mode, the demo otherwise. Live:
// the pool's markets (prices, rates, factors) name nobody and load direct in Balanced, on their own, so they show while
// the account's position (through Nym) is on its way or after it failed (with a Retry).
import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Droplets, LoaderCircle, ShieldAlert } from "lucide-react";
import type { ProtocolAdapters, ProtocolPosition } from "@snap/utils/mock";
import { formatUnits, isAddress } from "viem";

import {
  Alerts,
  AmountInput,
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
  adapterOf,
  fmtUnits,
  parseInput,
  plain,
  useAction,
  type PanelProps,
  PanelAccount,
} from "./shared";
import { BoostCard, Chips, EModeCard, HistoryCard, HubCard, RewardsCard, TextField, VaiCard, VaultsCard, healthText } from "./VenusMore";
import { usd } from "../../data";
import { autoGasEnabled, gasCoveredFor } from "../../gas";
import { accountFeeHelpText } from "../../GasActions";
import { mask } from "../../privacy";
import { useStaleWhileRevalidate } from "../fastOpen";

export type Venus = ProtocolAdapters["venus"];
export type Account = Awaited<ReturnType<Venus["actions"]["account"]>>;
export type Market = Account["markets"][number];
export type PoolId = Account["pool"];
type Mode = "supply" | "withdraw" | "borrow" | "repay";
export type ActionHook = ReturnType<typeof useAction>;

export const MIN_HEALTH = 1.1;
export const WARN_HEALTH = 1.2;
/** BNB kept for gas when supplying or wrapping BNB (as the adapter's GAS_RESERVE), when the account doesn't say. */
const GAS_RESERVE = 200_000_000_000_000n;
/**
 * What a Max keeps back in BNB: the core's own figure (Account.gasReserve from ctx.feeReserve: 0 when the account pays
 * its fees in USDC or WBNB through SNAP!'s sponsor), else the adapter's default.
 */
const reserveOf = (a: Account) => (a as Account & { gasReserve?: bigint }).gasReserve ?? GAS_RESERVE;

const risk = (h: number) => (Number.isFinite(h) ? Math.max(0, Math.min(1, 1 / h)) : 0);
export const pct = (n: number) => `${n < 0.01 && n > 0 ? "<0.01" : n.toFixed(2)}%`;
const usdOf = (amount: bigint, m: Market) => (Number(amount) / 10 ** m.decimals) * m.priceUsd;
const POOL_LABEL: Record<PoolId, string> = { core: "Core", defi: "DeFi", gamefi: "GameFi", lsbnb: "LS BNB" };
const poolName = (p: PoolId) => (p === "core" ? "core pool" : `${POOL_LABEL[p]} pool`);
const priceText = (p: number) => (p >= 1 ? usd(p) : `$${p.toPrecision(3)}`);

/** Supplied and borrowed markets as positions for the shared list. */
function positionsOf(a: Account): ProtocolPosition[] {
  const out: ProtocolPosition[] = [];
  for (const m of a.markets) {
    if (m.supplied > 0n)
      out.push({
        id: `supply-${m.id}`,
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
        id: `borrow-${m.id}`,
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
  if (a.vaiDebt > 0n)
    out.push({
      id: "vai",
      label: "VAI minted",
      kind: "borrow",
      rows: [{ label: "Owed", value: `${fmtUnits(a.vaiDebt, 18)} VAI` }],
      valueUsd: -Number(a.vaiDebt) / 1e18,
      risk: risk(a.health),
      note: "Counts as debt against your core pool collateral",
    });
  return out;
}

/** `index`: the account the panel acts for (MAIN_ACCOUNT, -1, for the main account). */
function alertsOf(a: Account, index: number): string[] {
  const out: string[] = [];
  if (a.shortfallUsd > 0) out.push(`Venus can liquidate this position now (short by ${usd(a.shortfallUsd)}): repay or add collateral`);
  else if (a.borrowedUsd > 0 && a.health < WARN_HEALTH) out.push(`Health ${healthText(a.health)}: repay or add collateral soon`);
  // An account's fees are sponsored (paid in its USDC or WBNB, or by the gas account): no BNB warning unless none of
  // them can pay (gas.ts gasCoveredFor). The main account pays its own fees in BNB.
  if (a.gas < GAS_RESERVE && !gasCoveredFor({ index }))
    out.push(
      index >= 0
        ? `This account can't pay network fees: ${accountFeeHelpText().replace(/^Add/, "add")}${autoGasEnabled() ? "" : " in Profile"}`
        : "Low on BNB for network fees: add BNB to your main address, or turn on Cover network fees automatically in Profile",
    );
  return out;
}

export default function VenusPanel({ subWallet, wallet, changed, hidden, mode: holder = "private" }: PanelProps) {
  const [meta, setMeta] = useState<Venus["meta"] | null>(null);
  const [pool, setPool] = useState<PoolId>("core");
  const [asset, setAsset] = useState("USDC");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    void adapterOf("venus").then((v) => live && setMeta(v.meta), () => undefined);
    return () => {
      live = false;
    };
  }, []);

  // The pool's account, stale-while-revalidate (fastOpen.ts): live, the last read for this account and pool paints
  // at once with an "Updating…" marker while the fresh one goes through the mixnet. Health is watched every 30 s
  // while the panel is open (nobody watches it while the app is closed).
  const read = useCallback(async () => (await adapterOf("venus")).actions.account(subWallet, pool), [subWallet, pool]);
  const r = useStaleWhileRevalidate<Account>("panel", `venus:${subWallet}:${pool}`, read, 30_000);
  const { value: account, error: loadError, loading, stale, savedAt, reload } = r;
  const load = useCallback(() => reload(), [reload]);

  const after = useCallback(async () => {
    changed();
    setTick((x) => x + 1);
    await load();
  }, [changed, load]);
  const action = useAction(after);

  const switchPool = (p: PoolId) => {
    setPool(p);
    setAsset(p === "core" ? "USDC" : `${p}:USDT`);
  };

  return (
    <div className="ppPanel">
      <Notes notes={meta?.notes} mainNotes={meta?.mainNotes} mode={holder} />
      <Segmented<PoolId>
        ariaLabel="Venus pool"
        value={pool}
        onChange={switchPool}
        options={(["core", "defi", "gamefi", "lsbnb"] as const).map((p) => ({ value: p, label: POOL_LABEL[p] }))}
        disabled={action.busy !== null}
      />
      <ReadError text={loadError} onRetry={() => void load()} loading={loading} />
      {!account && !loadError && <Loading text="Reading your Venus position…" />}
      {(!account || account.pool !== pool) && <PoolMarkets pool={pool} />}
      {account && account.pool === pool && (
        <div className="ppCols">
          <div>
            <Health account={account} hidden={hidden} loading={loading} reload={() => void load()} stale={stale} savedAt={savedAt} />
            <Act account={account} subWallet={subWallet} action={action} hidden={hidden} asset={asset} setAsset={setAsset} />
            {pool === "core" && <EModeCard account={account} subWallet={subWallet} after={after} hidden={hidden} />}
            {pool === "core" && <BoostCard account={account} subWallet={subWallet} after={after} hidden={hidden} />}
            {pool === "core" && <VaiCard account={account} subWallet={subWallet} after={after} hidden={hidden} tick={tick} />}
          </div>
          <div>
            {/* SNAP!'s tokens in this account, from the shared balance read (Venus lends its own test tokens). */}
            <Card title="Holdings">
              <Balances balances={holdingsOf(wallet)} hidden={hidden} wallet={wallet} />
            </Card>
            <MarketsCard account={account} subWallet={subWallet} action={action} hidden={hidden} onPick={setAsset} />
            <Faucet account={account} subWallet={subWallet} action={action} hidden={hidden} asset={asset} />
            {pool === "core" && <HubCard account={account} subWallet={subWallet} after={after} hidden={hidden} />}
            <RewardsCard pool={pool} subWallet={subWallet} after={after} tick={tick} />
            <VaultsCard subWallet={subWallet} address={account.address} after={after} hidden={hidden} tick={tick} />
            <HistoryCard pool={pool} subWallet={subWallet} hidden={hidden} tick={tick} />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The pool's markets as anyone sees them (VenusActions.markets: public, direct in Balanced), shown until the account's
 * position has been read, so the rates never wait on (or vanish with) the account's read through Nym.
 */
function PoolMarkets({ pool }: { pool: PoolId }) {
  const read = useCallback(async () => (await adapterOf("venus")).actions.markets(pool), [pool]);
  const { value, error, loading, reload } = useStaleWhileRevalidate<Awaited<ReturnType<Venus["actions"]["markets"]>>>("panel", `venus-markets:${pool}`, read);
  return (
    <Card title="Markets" extra={<Reload onClick={() => void reload()} loading={loading} />}>
      {value ? (
        <Rows
          rows={value.map((m) => ({
            label: m.symbol,
            value: `${m.priceUsd > 0 ? priceText(m.priceUsd) : "No price"} · supply ${m.canSupply ? pct(m.supplyApy) : "closed"} · borrow ${m.borrowOpen ? pct(m.borrowApy) : "closed"}`,
          }))}
        />
      ) : (
        !error && <Loading text="Reading Venus's markets…" />
      )}
      <ReadError text={value ? "" : error} onRetry={() => void reload()} loading={loading} />
    </Card>
  );
}

/** Supplied, borrowed, borrow limit, health factor, liquidation point and prices, with the positions. */
function Health({ account: a, hidden, loading, reload, stale, savedAt }: { account: Account; hidden: boolean; loading: boolean; reload: () => void; stale: boolean; savedAt: number | null }) {
  const panel = useContext(PanelAccount);
  const [adapter, setAdapter] = useState<Venus | null>(null);
  useEffect(() => {
    void adapterOf("venus").then(setAdapter);
  }, []);
  const used = a.borrowLimitUsd > 0 ? (a.borrowedUsd / a.borrowLimitUsd) * 100 : 0;
  const r = risk(a.health);
  const level = a.borrowedUsd === 0 ? "" : a.health < MIN_HEALTH ? "high" : a.health < WARN_HEALTH ? "mid" : "";
  const prices = adapter ? adapter.actions.liquidationPrices(a) : [];
  const group = a.eModeGroups.find((g) => g.id === a.eMode);
  return (
    <Card
      title="Your Venus position"
      extra={
        <>
          <Freshness stale={stale} loading={loading} savedAt={savedAt} />
          <Reload onClick={reload} loading={loading} />
        </>
      }
    >
      <Alerts alerts={alertsOf(a, panel?.index ?? -1)} />
      <Rows
        rows={[
          { label: "Pool", value: a.pool === "core" ? `Core pool${group ? ` · ${group.label} E-mode` : ""}` : `${POOL_LABEL[a.pool]} (isolated: its own collateral and health)` },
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
      {prices.length > 0 && (
        <Rows
          rows={prices.map((p) => ({
            label: `${p.symbol} liquidation price`,
            value:
              p.liquidationPriceUsd === null
                ? p.side === "collateral"
                  ? "No fall in this price alone liquidates you"
                  : "No rise in this price alone liquidates you"
                : mask(hidden, `${priceText(p.liquidationPriceUsd)} (${p.movePct! >= 0 ? "+" : ""}${p.movePct!.toFixed(1)}% from ${priceText(p.priceUsd)})`),
          }))}
        />
      )}
      <Positions positions={positionsOf(a)} hidden={hidden} title="Positions" empty="Nothing supplied or borrowed in this pool yet." />
    </Card>
  );
}

/** Every market of the pool: oracle price, rates, wallet, supplied and borrowed, and the collateral switch. */
function MarketsCard({ account: a, subWallet, action, hidden, onPick }: { account: Account; subWallet: number; action: ActionHook; hidden: boolean; onPick: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const busy = action.busy !== null;
  const toggle = (m: Market) =>
    action.run(`collateral:${m.id}`, async (opts) => (await adapterOf("venus")).actions.setCollateral(subWallet, { asset: m.id, enabled: !m.collateral }, opts), (r) => r.detail);
  const used = a.markets.filter((m) => m.supplied > 0n || m.borrowed > 0n || m.collateral || m.wallet > 0n);
  const shown = all ? a.markets : used.length ? used : a.markets.slice(0, 3);
  return (
    <Card title="Markets" extra={<button type="button" className="prGhost" onClick={() => setAll((x) => !x)}>{all ? "Only mine" : `All ${a.markets.length}`}</button>}>
      <ul className="ppPositions" style={{ listStyle: "none", padding: 0, margin: 0 }}>
        {shown.map((m) => (
          <li key={m.id} className="ppPosition">
            <div className="ppPositionHead">
              <b>
                <button type="button" className="prGhost" onClick={() => onPick(m.id)} aria-label={`Use ${m.symbol} in the form`} style={{ padding: 0, border: 0 }}>
                  {m.symbol}
                </button>
                {m.faucet && <em className="ppTest">test</em>}
              </b>
              <span>{m.priceUsd > 0 ? `${priceText(m.priceUsd)} (Venus oracle)` : "No price"}</span>
            </div>
            <dl className="ppRows">
              <div>
                <dt>Supply APY</dt>
                <dd>{m.canSupply ? pct(m.supplyApy) : m.illiquid ? "Can't pay withdrawals now" : "Supply closed"}</dd>
              </div>
              <div>
                <dt>Borrow APY</dt>
                <dd>{m.canBorrow ? pct(m.borrowApy) : "Not borrowable now"}</dd>
              </div>
              <div>
                <dt>Collateral factor</dt>
                <dd>{m.collateralFactor > 0 ? `${Math.round(m.collateralFactor * 100)}% (liquidation at ${Math.round(m.liquidationThreshold * 100)}%)` : "Not collateral"}</dd>
              </div>
              {m.wallet > 0n && (
                <div>
                  <dt>In wallet</dt>
                  <dd>{mask(hidden, `${fmtUnits(m.wallet, m.decimals)} ${m.symbol}`)}</dd>
                </div>
              )}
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
                  {action.busy === `collateral:${m.id}` ? <LoaderCircle size={14} className="prSpin" /> : null}
                  {m.collateral ? "Stop using as collateral" : "Use as collateral"}
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {action.busy?.startsWith("collateral:") ? <ProgressSteps progress={action.progress} /> : null}
    </Card>
  );
}

/** Venus's public faucets for its test tokens (testnet only), and WBNB back to BNB. */
function Faucet({ account: a, subWallet, action, hidden, asset }: { account: Account; subWallet: number; action: ActionHook; hidden: boolean; asset: string }) {
  const [adapter, setAdapter] = useState<Venus | null>(null);
  useEffect(() => {
    void adapterOf("venus").then(setAdapter);
  }, []);
  const busy = action.busy !== null;
  // USDC and USDT always (the stablecoins most flows start from), plus the market picked in the form.
  const ids = [...new Set([...(a.pool === "core" ? ["USDC", "USDT"] : [`${a.pool}:USDT`]), asset])].filter((id) => a.markets.find((x) => x.id === id)?.faucet);
  const wbnb = a.markets.find((m) => m.wrapped);
  const get = (m: Market, amount: bigint) =>
    action.run(`faucet:${m.id}`, async (opts) => (await adapterOf("venus")).actions.getTestTokens(subWallet, { asset: m.id, amount }, opts), (r) => r.detail);
  const unwrap = (amount: bigint) => action.run("unwrap", async (opts) => (await adapterOf("venus")).actions.unwrap(subWallet, { amount }, opts), (r) => r.detail);
  return (
    <Card title="Venus test tokens" extra={<Droplets size={16} aria-hidden />}>
      <p className="prHint">
        {subWallet < 0
          ? "Venus on testnet lends its own test tokens, not your USDC. Your main address mints them from public faucets: free, worthless and public."
          : "Venus on testnet lends its own test tokens, not the USDC the relay sent. This account mints them itself from public faucets: free, worthless, and visible on chain."}
      </p>
      <div className="ppPositionActions" style={{ flexWrap: "wrap" }}>
        {adapter &&
          ids.map((id) => {
            const m = a.markets.find((x) => x.id === id)!;
            const amount = adapter.actions.faucetAmount(m);
            return (
              <button key={id} type="button" className="prGhost" onClick={() => void get(m, amount)} disabled={busy}>
                {action.busy === `faucet:${id}` ? <LoaderCircle size={14} className="prSpin" /> : null} Get {fmtUnits(amount, m.decimals)} {m.symbol}
                <small> (have {mask(hidden, fmtUnits(m.wallet, m.decimals, 2))})</small>
              </button>
            );
          })}
        {wbnb && wbnb.wallet > 0n && (
          <button type="button" className="prGhost" onClick={() => void unwrap(wbnb.wallet)} disabled={busy}>
            {action.busy === "unwrap" ? <LoaderCircle size={14} className="prSpin" /> : null} Unwrap {mask(hidden, fmtUnits(wbnb.wallet, 18))} WBNB to BNB
          </button>
        )}
      </div>
      {action.busy?.startsWith("faucet:") || action.busy === "unwrap" ? <ProgressSteps progress={action.progress} /> : null}
    </Card>
  );
}

/** Which markets each action offers: the ones where it can do something, or all of them. */
function marketsFor(mode: Mode, a: Account): Market[] {
  const pick = (f: (m: Market) => boolean) => {
    const l = a.markets.filter(f);
    return l.length ? l : a.markets;
  };
  switch (mode) {
    case "supply":
      return pick((m) => m.canSupply || m.wallet > 0n);
    case "withdraw":
      return pick((m) => m.supplied > 0n);
    case "borrow":
      return pick((m) => m.canBorrow || m.borrowed > 0n);
    case "repay":
      return pick((m) => m.borrowed > 0n || m.canBorrow);
  }
}

/** Supply, withdraw, borrow, repay (also for another address): one form, with the health factor before and after. */
function Act({ account: a, subWallet, action, hidden, asset, setAsset }: { account: Account; subWallet: number; action: ActionHook; hidden: boolean; asset: string; setAsset: (id: string) => void }) {
  const [mode, setMode] = useState<Mode>("supply");
  const [text, setText] = useState("");
  const [maxed, setMaxed] = useState(false);
  const [collateral, setCollateral] = useState(true);
  const [forOther, setForOther] = useState(false);
  const [other, setOther] = useState("");
  const [otherDebt, setOtherDebt] = useState<bigint | null>(null);
  const [adapter, setAdapter] = useState<Venus | null>(null);
  useEffect(() => {
    void adapterOf("venus").then(setAdapter);
  }, []);

  const markets = marketsFor(mode, a);
  const m = markets.find((x) => x.id === asset) ?? markets[0]!;
  useEffect(() => {
    if (m.id !== asset) setAsset(m.id);
  }, [m.id, asset, setAsset]);

  const behalf = forOther && (mode === "supply" || mode === "repay");
  const otherOk = behalf && isAddress(other.trim(), { strict: false });
  // Their debt, for "repay for another address" (one read naming that address alone).
  useEffect(() => {
    setOtherDebt(null);
    if (!adapter || !otherOk || mode !== "repay") return;
    let live = true;
    void adapter.actions
      .debtOf(other.trim() as `0x${string}`, m.id)
      .then((d) => live && setOtherDebt(d))
      .catch(() => live && setOtherDebt(null));
    return () => {
      live = false;
    };
  }, [adapter, otherOk, other, mode, m.id]);

  const max = useMemo(() => {
    if (!adapter) return 0n;
    switch (mode) {
      case "supply": {
        const keep = reserveOf(a);
        const room = m.wallet + (m.wrapped && a.gas > keep ? a.gas - keep : 0n);
        return m.underlying ? room : m.wallet > keep ? m.wallet - keep : 0n;
      }
      case "withdraw":
        return adapter.actions.maxWithdraw(a, m.id);
      case "borrow":
        return adapter.actions.maxBorrow(a, m.id);
      case "repay":
        return behalf ? (otherDebt ?? 0n) : m.borrowed;
    }
  }, [adapter, mode, m, a, behalf, otherDebt]);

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
  const check = adapter && amount && !behalf ? adapter.actions.preview(a, { kind: mode, asset: m.id, amount }) : null;
  // Repaying everything may mint a little interest from the faucet, so the wallet check doesn't apply to 'all'.
  let refusal = check?.refusal && !(all && mode === "repay" && m.faucet) ? check.refusal : null;
  if (behalf && amount) {
    if (!otherOk) refusal = "Enter the address you're paying for (0x followed by 40 hex characters)";
    else if (other.trim().toLowerCase() === a.address.toLowerCase()) refusal = "That is this account: turn off “for another address”";
    else if (mode === "supply" && !m.underlying) refusal = "Venus has no supply-on-behalf for native BNB: use WBNB";
    else if (mode === "repay" && otherDebt === 0n) refusal = `That address owes no ${m.symbol} in this pool`;
    else if (mode === "repay" && !all && amount > m.wallet) refusal = `This account has only ${fmtUnits(m.wallet, m.decimals)} ${m.symbol}`;
    else if (mode === "supply" && amount > m.wallet) refusal = `This account has only ${fmtUnits(m.wallet, m.decimals)} ${m.symbol}`;
  }

  const busy = action.busy !== null;
  const label = { supply: "Supply", withdraw: "Withdraw", borrow: "Borrow", repay: "Repay" }[mode];
  const reset = () => {
    setText("");
    setMaxed(false);
    action.clear();
  };

  const submit = () => {
    if (!adapter || !amount || refusal) return;
    const v = adapter.actions;
    const to = behalf ? (other.trim() as `0x${string}`) : undefined;
    void action.run(
      `act:${mode}`,
      (opts) => {
        switch (mode) {
          case "supply":
            return v.supply(subWallet, { asset: m.id, amount: amount!, collateral: !to && collateral && !m.collateral, onBehalfOf: to }, opts);
          case "withdraw":
            return v.withdraw(subWallet, { asset: m.id, amount: all ? "all" : amount! }, opts);
          case "borrow":
            return v.borrow(subWallet, { asset: m.id, amount: amount! }, opts);
          case "repay":
            return v.repay(subWallet, { asset: m.id, amount: all ? "all" : amount!, onBehalfOf: to }, opts);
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
      ? `In wallet ${fmtUnits(m.wallet, m.decimals)} ${m.symbol}${m.wrapped ? " (+ BNB to wrap)" : ""}`
      : mode === "withdraw"
        ? `Supplied ${fmtUnits(m.supplied, m.decimals)} ${m.symbol}`
        : `Up to ${fmtUnits(max, m.decimals)} ${m.symbol}`;

  const after = check?.after;
  const wrap = mode === "supply" && m.wrapped && amount && amount > m.wallet ? amount - m.wallet : 0n;
  return (
    <Card title="Lend and borrow">
      <Segmented<Mode>
        ariaLabel="Action"
        value={mode}
        onChange={(x) => {
          setMode(x);
          reset();
        }}
        options={[
          { value: "supply", label: "Supply" },
          { value: "withdraw", label: "Withdraw" },
          { value: "borrow", label: "Borrow" },
          { value: "repay", label: "Repay" },
        ]}
        disabled={busy}
      />
      <Chips
        ariaLabel="Market"
        value={m.id}
        onChange={(x) => {
          setAsset(x);
          setText("");
          setMaxed(false);
        }}
        options={markets.map((x) => ({ value: x.id, label: x.symbol }))}
        disabled={busy}
      />
      {(mode === "supply" || mode === "repay") && (
        <button
          type="button"
          className="prGhost"
          aria-pressed={forOther}
          onClick={() => {
            setForOther((x) => !x);
            reset();
          }}
          disabled={busy}
        >
          {forOther ? `${label} for this account instead` : `${label} for another address`}
        </button>
      )}
      {behalf && <TextField label={mode === "supply" ? "Supply for (address)" : "Repay the debt of (address)"} value={other} onChange={setOther} placeholder="0x…" disabled={busy} />}
      {behalf && mode === "repay" && otherOk && otherDebt !== null && <p className="prHint">They owe {fmtUnits(otherDebt, m.decimals)} {m.symbol} in the {poolName(a.pool)}.</p>}
      <AmountInput
        value={text}
        onChange={(v) => {
          setText(v);
          setMaxed(v === formatUnits(max, m.decimals));
        }}
        symbol={m.symbol}
        balance={mask(hidden, balanceText)}
        max={max > 0n ? formatUnits(max, m.decimals) : undefined}
        disabled={busy}
        ariaLabel={`${label} amount in ${m.symbol}`}
      />
      {mode === "supply" && !behalf && !m.collateral && m.collateralFactor > 0 && (
        <label className="prHint">
          <input type="checkbox" checked={collateral} onChange={(e) => setCollateral(e.target.checked)} disabled={busy} /> Use as collateral (lets you borrow against it; it can then be liquidated)
        </label>
      )}
      {mode === "borrow" && a.borrowLimitUsd === 0 && <p className="prHint">Supply something as collateral in this pool first.</p>}
      {wrap > 0n && <p className="prHint">SNAP! wraps {fmtUnits(wrap, 18)} BNB into WBNB first (same sheet).</p>}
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
      <Notice text={action.notice} hashes={action.hashes} />
      <p className="prHint">
        {behalf
          ? "Paying for another address links it to this account on chain: Venus and everyone can see who paid."
          : subWallet < 0
            ? "Venus sees your main address and its whole position, in public, tied to everything else that address does."
            : "Venus sees this account's address and its whole position, like anyone on chain. Nothing on-chain sends to it from your main account directly."}
      </p>
    </Card>
  );
}
