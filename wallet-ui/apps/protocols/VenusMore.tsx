"use client";
// Venus beyond lending, for VenusPanel: core pool E-mode, rewards (XVS and the isolated pools' tokens), VAI (mint,
// repay, the Peg Stability Module), the XVS and VAI vaults, Prime, governance (delegate, vote) and interest history.
// Each card loads its own data through snap.protocols.get("venus") and runs one action at a time with one sheet.
import { useCallback, useEffect, useRef, useState } from "react";
import { Gift, Landmark, LoaderCircle, ShieldAlert, Vote } from "lucide-react";
import { formatUnits, isAddress } from "viem";

import { AmountInput, Cancelled, Card, ErrorText, Loading, Notice, ProgressSteps, Reload, Rows, Segmented, adapterOf, fmtUnits, parseInput, plain, useAction } from "./shared";
import type { Account, PoolId, Venus } from "./VenusPanel";
import { mask } from "../../privacy";
import { routeVia } from "../../snap";
import TxLink from "../../TxLink";

type Vai = Awaited<ReturnType<Venus["actions"]["vai"]>>;
type Vaults = Awaited<ReturnType<Venus["actions"]["vaults"]>>;
type Vault = Vaults["vaults"][number];
type Rewards = Awaited<ReturnType<Venus["actions"]["rewards"]>>;
type Proposal = Awaited<ReturnType<Venus["actions"]["proposals"]>>[number];
type Interest = Awaited<ReturnType<Venus["actions"]["history"]>>[number];

export const healthText = (h: number) => (Number.isFinite(h) ? h.toFixed(2) : "No debt");

/**
 * One of many (Venus markets, vaults): a single row of chip keys that scrolls sideways (the shared Segmented is for a
 * few options in one track). The chosen one is a filled berry key and is kept in view.
 */
export function Chips<T extends string>({ value, options, onChange, ariaLabel, disabled }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; ariaLabel: string; disabled?: boolean }) {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Sideways only: the page itself never scrolls to the row.
    const el = row.current;
    const chosen = el?.querySelector<HTMLElement>('[aria-checked="true"]');
    if (!el || !chosen) return;
    const left = chosen.offsetLeft - el.offsetLeft;
    if (left < el.scrollLeft || left + chosen.offsetWidth > el.scrollLeft + el.clientWidth) el.scrollLeft = left - 8;
  }, [value]);
  return (
    <div ref={row} className="ppChips ppChipRow" role="radiogroup" aria-label={ariaLabel}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} onClick={() => onChange(o.value)} disabled={disabled}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A plain text field in the amount input's style (addresses). */
export function TextField({ label, value, onChange, placeholder, disabled }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; disabled?: boolean }) {
  return (
    <div className="prField">
      <span className="prLabel">{label}</span>
      <div className="prAmount">
        <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={label} disabled={disabled} spellCheck={false} />
      </div>
    </div>
  );
}

/** Loads `read` on mount, when its inputs change and when `tick` moves (after any action); reload on demand. */
function useRead<T>(read: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(read, deps);
  const reload = useCallback(async () => {
    const id = ++seq.current;
    setLoading(true);
    try {
      const d = await run();
      if (id === seq.current) {
        setData(d);
        setError("");
      }
    } catch (e) {
      if (id === seq.current) setError(plain(e));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [run]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { data, error, loading, reload };
}

const small = (amount: bigint, decimals: number) => (amount > 0n && fmtUnits(amount, decimals, 6) === "0" ? "less than 0.000001" : fmtUnits(amount, decimals, 6));
const ago = (s: number) => (s >= 3600 ? `${Math.round(s / 3600)} h` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`);

function Feedback({ action, prefix }: { action: ReturnType<typeof useAction>; prefix?: string }) {
  return (
    <>
      {action.busy && (!prefix || action.busy.startsWith(prefix)) ? <ProgressSteps progress={action.progress} /> : null}
      <Cancelled show={action.cancelled} />
      <ErrorText text={action.error} />
      <Notice text={action.notice} hashes={action.hashes} />
    </>
  );
}

// ------------------------------------------------------------------ E-mode

/** Core pool E-mode: higher factors for one family of assets, borrowing only what the group allows. */
export function EModeCard({ account: a, subWallet, after, hidden }: { account: Account; subWallet: number; after: () => Promise<void>; hidden: boolean }) {
  const action = useAction(after);
  const [adapter, setAdapter] = useState<Venus | null>(null);
  useEffect(() => {
    void adapterOf("venus").then(setAdapter);
  }, []);
  const mine = new Set(a.markets.map((m) => m.vToken.toLowerCase()));
  const symbol = (v: string) => a.markets.find((m) => m.vToken.toLowerCase() === v)?.symbol;
  // Only groups with at least one market SNAP! offers.
  const groups = a.eModeGroups.filter((g) => g.active && Object.keys(g.markets).some((v) => mine.has(v)));
  const current = a.eModeGroups.find((g) => g.id === a.eMode);
  const set = (group: number) => action.run(`emode:${group}`, async (opts) => (await adapterOf("venus")).actions.setEMode(subWallet, { group }, opts), (r) => r.detail);
  return (
    <Card title="E-mode">
      <p className="prHint">
        E-mode raises the collateral factor for one family of assets (stablecoins, BTC, BNB). In a group you can only borrow what the group allows. Now: <b>{current ? `${current.label} E-mode` : "off"}</b>.
      </p>
      <ul className="ppPositions" style={{ listStyle: "none", padding: 0, margin: 0 }}>
        {groups.map((g) => {
          const p = adapter?.actions.preview(a, { kind: "emode", group: g.id });
          const on = g.id === a.eMode;
          return (
            <li key={g.id} className="ppPosition">
              <div className="ppPositionHead">
                <b>{g.label}</b>
                <span>{on ? "On" : p && !p.refusal && a.borrowedUsd > 0 ? `Health → ${healthText(p.after.health)}` : ""}</span>
              </div>
              <dl className="ppRows">
                {Object.entries(g.markets)
                  .filter(([v]) => mine.has(v))
                  .map(([v, f]) => (
                    <div key={v}>
                      <dt>{symbol(v)}</dt>
                      <dd>
                        {f.collateralFactor > 0 ? `${Math.round(f.collateralFactor * 100)}% collateral` : "No collateral"}
                        {f.borrowAllowed ? " · borrowable" : ""}
                      </dd>
                    </div>
                  ))}
              </dl>
              {!on && p?.refusal && <p className="prHint">{p.refusal}</p>}
              <div className="ppPositionActions">
                {on ? (
                  <button type="button" className="key sm" onClick={() => void set(0)} disabled={action.busy !== null || !!adapter?.actions.preview(a, { kind: "emode", group: 0 }).refusal}>
                    {action.busy === "emode:0" ? <LoaderCircle size={14} className="prSpin" /> : null} Leave E-mode
                  </button>
                ) : (
                  <button type="button" className="key sm" onClick={() => void set(g.id)} disabled={action.busy !== null || !!p?.refusal}>
                    {action.busy === `emode:${g.id}` ? <LoaderCircle size={14} className="prSpin" /> : null} Turn on {g.label}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {current && <p className="prHint">{mask(hidden, `Borrow limit in E-mode: $${a.borrowLimitUsd.toFixed(2)}.`)}</p>}
      <Feedback action={action} />
    </Card>
  );
}

// ------------------------------------------------------------------ rewards

/** Rewards waiting in the pool: XVS (core) or each distributor's token (isolated pools). */
export function RewardsCard({ pool, subWallet, after, tick }: { pool: PoolId; subWallet: number; after: () => Promise<void>; tick: number }) {
  const { data, error, loading, reload } = useRead<Rewards>(async () => (await adapterOf("venus")).actions.rewards(subWallet, pool), [subWallet, pool, tick]);
  const action = useAction(after);
  const due = data?.items.filter((x) => x.amount > 0n) ?? [];
  const claim = () => action.run("claim", async (opts) => (await adapterOf("venus")).actions.claimRewards(subWallet, { pool }, opts), (r) => r.detail);
  return (
    <Card title="Rewards" extra={<Reload onClick={() => void reload()} loading={loading} />}>
      <ErrorText text={error} />
      {!data && !error && <Loading text="Reading rewards…" />}
      {data && (
        <>
          <Rows rows={data.items.map((x) => ({ label: x.symbol, value: `${small(x.amount, x.decimals)}${x.amount > 0n && !x.funded ? " (Venus's testnet pot is empty: pays nothing now)" : ""}` }))} />
          {data.items.length === 0 && <p className="prHint">This pool pays no extra rewards.</p>}
          {pool !== "core" && <p className="prHint">On testnet these pools' reward programs have ended, so little or nothing accrues.</p>}
          <button type="button" className="key sm" onClick={() => void claim()} disabled={action.busy !== null || due.length === 0}>
            {action.busy ? <LoaderCircle size={14} className="prSpin" /> : <Gift size={14} />} Claim rewards
          </button>
        </>
      )}
      <Feedback action={action} />
    </Card>
  );
}

// ------------------------------------------------------------------ VAI

type VaiMode = "mint" | "repay" | "toVai" | "toUsdt";

/** VAI: Venus's stablecoin, minted against core pool collateral (Prime holders only) or swapped 1:1 in USD at the PSM. */
export function VaiCard({ account: a, subWallet, after, hidden, tick }: { account: Account; subWallet: number; after: () => Promise<void>; hidden: boolean; tick: number }) {
  const { data: v, error, loading, reload } = useRead<Vai>(async () => (await adapterOf("venus")).actions.vai(subWallet), [subWallet, tick]);
  const action = useAction(after);
  const [mode, setMode] = useState<VaiMode>("toVai");
  const [text, setText] = useState("");
  const [adapter, setAdapter] = useState<Venus | null>(null);
  useEffect(() => {
    void adapterOf("venus").then(setAdapter);
  }, []);
  const decimals = mode === "toVai" || mode === "toUsdt" ? 6 : 18;
  let amount: bigint | null = null;
  let inputError = "";
  if (text) {
    try {
      amount = parseInput(text, decimals);
    } catch (e) {
      inputError = plain(e);
    }
  }
  const limits = v ? { mintable: v.mintable, primeOnly: v.primeOnly, isPrime: v.isPrime, wallet: v.wallet } : undefined;
  let refusal: string | null = null;
  if (v && adapter && amount) {
    if (mode === "mint" || mode === "repay") refusal = adapter.actions.preview(a, { kind: mode === "mint" ? "vai-mint" : "vai-repay", amount }, limits).refusal;
    else if (v.psm.paused) refusal = "Venus has paused the Peg Stability Module";
    else if (mode === "toVai" && amount > v.usdt) refusal = `This account has only ${fmtUnits(v.usdt, 6)} USDT: get test USDT first`;
    else if (mode === "toUsdt" && BigInt(Math.ceil(Number(amount) * v.psm.vaiPerUsdt * (1 + v.psm.feeOutPct / 100))) * 10n ** 12n > v.wallet) refusal = `This account has only ${fmtUnits(v.wallet, 18)} VAI`;
  }
  const max = !v || !adapter ? 0n : mode === "mint" ? adapter.actions.maxVaiMint(a, limits!) : mode === "repay" ? (v.debt < v.wallet ? v.debt : v.wallet) : mode === "toVai" ? v.usdt : 0n;
  const label = { mint: "Mint VAI", repay: "Repay VAI", toVai: "Swap USDT for VAI", toUsdt: "Swap VAI for USDT" }[mode];
  const submit = () => {
    if (!amount || refusal) return;
    void action.run(
      "vai",
      async (opts) => {
        const x = (await adapterOf("venus")).actions;
        if (mode === "mint") return x.mintVai(subWallet, { amount: amount! }, opts);
        if (mode === "repay") return x.repayVai(subWallet, { amount: v && amount! >= v.debt ? "all" : amount! }, opts);
        return x.swapPsm(subWallet, { direction: mode, usdt: amount! }, opts);
      },
      (r) => {
        setText("");
        return r.detail;
      },
    );
  };
  return (
    <Card title="VAI" extra={<Reload onClick={() => void reload()} loading={loading} />}>
      <ErrorText text={error} />
      {!v && !error && <Loading text="Reading VAI…" />}
      {v && (
        <>
          <Rows
            rows={[
              { label: "VAI owed", value: mask(hidden, `${fmtUnits(v.debt, 18)} VAI (${v.repayApr.toFixed(2)}% a year)`) },
              { label: "In wallet", value: mask(hidden, `${fmtUnits(v.wallet, 18)} VAI · ${fmtUnits(v.usdt, 6)} USDT`) },
              { label: "Minting", value: v.primeOnly && !v.isPrime ? "Prime holders only (see Vaults: 1,000 XVS staked)" : `Up to ${fmtUnits(v.mintable, 18)} VAI` },
              { label: "Peg Stability Module", value: v.psm.paused ? "Paused" : `1 test USDT = ${v.psm.vaiPerUsdt} VAI (USDT priced at $${v.psm.vaiPerUsdt}); fee in ${v.psm.feeInPct}%, out ${v.psm.feeOutPct}%` },
            ]}
          />
          <Segmented<VaiMode>
            ariaLabel="VAI action"
            value={mode}
            onChange={(x) => {
              setMode(x);
              setText("");
              action.clear();
            }}
            options={[
              { value: "toVai", label: "Get VAI" },
              { value: "toUsdt", label: "Sell VAI" },
              { value: "mint", label: "Mint" },
              { value: "repay", label: "Repay" },
            ]}
            disabled={action.busy !== null}
          />
          <AmountInput
            value={text}
            onChange={setText}
            symbol={decimals === 6 ? "USDT" : "VAI"}
            label={mode === "toUsdt" ? "USDT to get" : "Amount"}
            max={max > 0n ? formatUnits(max, decimals) : undefined}
            disabled={action.busy !== null}
            ariaLabel={`${label} amount`}
          />
          {inputError && <p className="prHint">{inputError}</p>}
          {refusal && (
            <div className="prError" role="alert">
              <ShieldAlert size={15} /> {refusal}
            </div>
          )}
          <button type="button" className="key primary" onClick={submit} disabled={action.busy !== null || !amount || !!refusal}>
            {action.busy ? <LoaderCircle size={15} className="prSpin" /> : null} {label}
          </button>
          <p className="prHint">Minted VAI is debt against your core pool collateral and lowers the health factor. Swaps at the module are public, like any transaction.</p>
        </>
      )}
      <Feedback action={action} />
    </Card>
  );
}

// ------------------------------------------------------------------ vaults, Prime, governance

/** The XVS Vault's pools and the VAI Vault; Prime; voting power and proposals. */
export function VaultsCard({ subWallet, address, after, hidden, tick }: { subWallet: number; address: `0x${string}`; after: () => Promise<void>; hidden: boolean; tick: number }) {
  const [open, setOpen] = useState(false);
  return (
    <Card title="Vaults, Prime and voting" extra={<button type="button" className="key sm" onClick={() => setOpen((x) => !x)} aria-expanded={open}>{open ? "Hide" : "Show"}</button>}>
      {!open ? <p className="prHint">Stake VAI or XVS for XVS, claim Prime, delegate and vote. Opens with about 20 reads{routeVia(subWallet < 0 ? "main" : "account") === "nym" ? " through the mixnet" : ""}.</p> : <VaultsBody subWallet={subWallet} address={address} after={after} hidden={hidden} tick={tick} />}
    </Card>
  );
}

function VaultsBody({ subWallet, address, after, hidden, tick }: { subWallet: number; address: `0x${string}`; after: () => Promise<void>; hidden: boolean; tick: number }) {
  const { data, error, loading, reload } = useRead<Vaults>(async () => (await adapterOf("venus")).actions.vaults(subWallet), [subWallet, tick]);
  const [pick, setPick] = useState("");
  const vault = data?.vaults.find((x) => x.id === pick) ?? data?.vaults[0];
  return (
    <>
      <ErrorText text={error} />
      {!data && !error && <Loading text="Reading vaults…" />}
      {data && vault && (
        <>
          <Reload onClick={() => void reload()} loading={loading} />
          <Chips ariaLabel="Vault" value={vault.id} onChange={setPick} options={data.vaults.map((x) => ({ value: x.id, label: x.name.replace("XVS Vault ", "XVS ") }))} />
          <VaultForm key={vault.id} vault={vault} subWallet={subWallet} after={after} hidden={hidden} />
          <PrimeBox data={data} subWallet={subWallet} after={after} hidden={hidden} />
          <Governance data={data} subWallet={subWallet} address={address} after={after} hidden={hidden} tick={tick} />
        </>
      )}
    </>
  );
}

function VaultForm({ vault: x, subWallet, after, hidden }: { vault: Vault; subWallet: number; after: () => Promise<void>; hidden: boolean }) {
  const action = useAction(after);
  const [mode, setMode] = useState<"stake" | "withdraw">("stake");
  const [text, setText] = useState("");
  let amount: bigint | null = null;
  let inputError = "";
  if (text) {
    try {
      amount = parseInput(text, x.token.decimals);
    } catch (e) {
      inputError = plain(e);
    }
  }
  const max = mode === "stake" ? x.wallet : x.staked;
  const refusal = amount && amount > max ? (mode === "stake" ? `This account has only ${fmtUnits(x.wallet, x.token.decimals)} ${x.token.symbol}` : `Only ${fmtUnits(x.staked, x.token.decimals)} ${x.token.symbol} is staked`) : null;
  const xvsVault = x.id !== "vai";
  const now = Math.floor(Date.now() / 1000);
  const go = (name: string, f: (v: Venus["actions"], opts: Parameters<Parameters<typeof action.run>[1]>[0]) => Promise<{ detail?: string }>) =>
    action.run(name, async (opts) => f((await adapterOf("venus")).actions, opts), (r) => {
      setText("");
      return r.detail;
    });
  return (
    <div className="prField" role="group" aria-label={x.name}>
      <Rows
        rows={[
          { label: "Staked", value: mask(hidden, `${fmtUnits(x.staked, x.token.decimals)} ${x.token.symbol}`) },
          { label: "XVS earned", value: mask(hidden, small(x.pending, 18)) },
          { label: "Earns", value: x.aprPct !== null ? `About ${x.aprPct.toFixed(2)}% a year in XVS` : "XVS released by Venus (none on testnet now)" },
          { label: "Withdrawing", value: xvsVault ? `Request, then wait ${ago(x.lockSeconds)}` : "Any time" },
          ...x.requests.map((r, i) => ({ label: `Request ${i + 1}`, value: mask(hidden, `${fmtUnits(r.amount, x.token.decimals)} ${x.token.symbol}, ${r.unlockAt <= now ? "unlocked" : `unlocks in ${ago(r.unlockAt - now)}`}`) })),
        ]}
      />
      <Segmented<"stake" | "withdraw">
        ariaLabel="Vault action"
        value={mode}
        onChange={(m) => {
          setMode(m);
          setText("");
        }}
        options={[
          { value: "stake", label: "Stake" },
          { value: "withdraw", label: xvsVault ? "Request withdrawal" : "Withdraw" },
        ]}
        disabled={action.busy !== null}
      />
      <AmountInput value={text} onChange={setText} symbol={x.token.symbol} balance={mask(hidden, `${mode === "stake" ? "In wallet" : "Staked"} ${fmtUnits(max, x.token.decimals)}`)} max={max > 0n ? formatUnits(max, x.token.decimals) : undefined} disabled={action.busy !== null} ariaLabel={`${mode === "stake" ? "Stake" : "Withdraw"} amount in ${x.token.symbol}`} />
      {inputError && <p className="prHint">{inputError}</p>}
      {refusal && (
        <div className="prError" role="alert">
          <ShieldAlert size={15} /> {refusal}
        </div>
      )}
      <div className="ppPositionActions" style={{ flexWrap: "wrap" }}>
        <button type="button" className="key primary" disabled={action.busy !== null || !amount || !!refusal} onClick={() => void go("vault", (v, o) => (mode === "stake" ? v.vaultStake(subWallet, { vault: x.id, amount: amount! }, o) : v.vaultWithdraw(subWallet, { vault: x.id, amount: amount! }, o)))}>
          {mode === "stake" ? "Stake" : xvsVault ? "Request withdrawal" : "Withdraw"}
        </button>
        <button type="button" className="key sm" disabled={action.busy !== null || x.pending === 0n} onClick={() => void go("claim", (v, o) => v.vaultClaim(subWallet, { vault: x.id }, o))}>
          Claim XVS
        </button>
        {xvsVault && (
          <button type="button" className="key sm" disabled={action.busy !== null || x.withdrawable === 0n} onClick={() => void go("execute", (v, o) => v.vaultExecute(subWallet, { vault: x.id }, o))}>
            Withdraw unlocked {x.withdrawable > 0n ? mask(hidden, fmtUnits(x.withdrawable, x.token.decimals)) : ""}
          </button>
        )}
      </div>
      <Feedback action={action} />
    </div>
  );
}

function PrimeBox({ data, subWallet, after, hidden }: { data: Vaults; subWallet: number; after: () => Promise<void>; hidden: boolean }) {
  const action = useAction(after);
  const p = data.prime;
  const enough = p.staked >= p.minimum;
  const go = (name: string, f: (v: Venus["actions"], opts: Parameters<Parameters<typeof action.run>[1]>[0]) => Promise<{ detail?: string }>) => action.run(name, async (opts) => f((await adapterOf("venus")).actions, opts), (r) => r.detail);
  return (
    <div className="prField" role="group" aria-label="Venus Prime">
      <span className="prLabel">
        <Landmark size={14} /> Venus Prime
      </span>
      <Rows
        rows={[
          { label: "Status", value: p.holder ? "Holder: earns a share of Venus income, can mint VAI" : p.stakedAt ? (p.remaining > 0 ? `Counting down: claim in ${ago(p.remaining)}` : "Ready to claim") : "Not started" },
          { label: "Needs", value: mask(hidden, `${fmtUnits(p.minimum, 18)} XVS staked for ${ago(p.periodSeconds)}; you have ${fmtUnits(p.staked, 18)}`) },
          ...p.pending.map((r) => ({ label: `Prime interest (${r.symbol})`, value: mask(hidden, small(r.amount, r.decimals)) })),
        ]}
      />
      {!enough && !p.holder && <p className="prHint">Testnet XVS can't be minted or borrowed (Venus's cap is reached), so 1,000 XVS isn't reachable here; the countdown and claim work once it is.</p>}
      <div className="ppPositionActions" style={{ flexWrap: "wrap" }}>
        {!p.holder && !p.stakedAt && (
          <button type="button" className="key sm" disabled={action.busy !== null || !enough || p.paused} onClick={() => void go("start", (v, o) => v.primeStart(subWallet, o))}>
            Start the countdown
          </button>
        )}
        {!p.holder && p.stakedAt > 0 && (
          <button type="button" className="key sm" disabled={action.busy !== null || p.remaining > 0} onClick={() => void go("claim", (v, o) => v.primeClaim(subWallet, o))}>
            Claim Prime
          </button>
        )}
        {p.pending.map((r) => (
          <button key={r.vToken} type="button" className="key sm" disabled={action.busy !== null} onClick={() => void go("interest", (v, o) => v.primeClaimInterest(subWallet, { vToken: r.vToken }, o))}>
            Claim {r.symbol} interest
          </button>
        ))}
      </div>
      <Feedback action={action} />
    </div>
  );
}

function Governance({ data, subWallet, address, after, hidden, tick }: { data: Vaults; subWallet: number; address: `0x${string}`; after: () => Promise<void>; hidden: boolean; tick: number }) {
  const action = useAction(after);
  const [to, setTo] = useState("");
  const props = useRead<Proposal[]>(async () => (await adapterOf("venus")).actions.proposals(subWallet), [subWallet, tick]);
  const go = (name: string, f: (v: Venus["actions"], opts: Parameters<Parameters<typeof action.run>[1]>[0]) => Promise<{ detail?: string }>) => action.run(name, async (opts) => f((await adapterOf("venus")).actions, opts), (r) => r.detail);
  const target = to.trim();
  return (
    <div className="prField" role="group" aria-label="Venus governance">
      <span className="prLabel">
        <Vote size={14} /> Governance
      </span>
      <Rows
        rows={[
          { label: "Voting power", value: mask(hidden, `${fmtUnits(data.votes.power, 18)} XVS`) },
          { label: "Votes go to", value: data.votes.delegate ? data.votes.delegate : "Nobody yet: delegate (to this account or anyone) to vote" },
        ]}
      />
      <TextField label="Delegate to (empty: this account)" value={to} onChange={setTo} placeholder="0x…" disabled={action.busy !== null} />
      <button
        type="button"
        className="key sm"
        disabled={action.busy !== null || (target !== "" && !isAddress(target, { strict: false }))}
        onClick={() => void go("delegate", (v, o) => v.delegateVotes(subWallet, { to: (target || address) as `0x${string}` }, o))}
      >
        Delegate votes
      </button>
      {props.error && <ErrorText text={props.error} />}
      {props.data && (
        <ul className="ppPositions" style={{ listStyle: "none", padding: 0, margin: 0 }} aria-label="Venus proposals">
          {props.data.map((p) => (
            <li key={p.id} className="ppPosition">
              <div className="ppPositionHead">
                <b>
                  {p.id}: {p.title}
                </b>
                <span>{p.state}</span>
              </div>
              {p.voted && <p className="prHint">You voted {["Against", "For", "Abstain"][p.voted.support]}.</p>}
              {p.state === "Active" && !p.voted && (
                <div className="ppPositionActions">
                  {(["For", "Against", "Abstain"] as const).map((c) => {
                    const support = ({ Against: 0, For: 1, Abstain: 2 } as const)[c];
                    return (
                      <button key={c} type="button" className="key sm" disabled={action.busy !== null} onClick={() => void go(`vote:${p.id}`, (v, o) => v.vote(subWallet, { proposalId: p.id, support }, o))}>
                        Vote {c}
                      </button>
                    );
                  })}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {props.data && !props.data.some((p) => p.state === "Active") && <p className="prHint">No proposal is open for votes right now.</p>}
      <Feedback action={action} />
    </div>
  );
}

// ------------------------------------------------------------------ Boost

/** Boost: a leveraged position in one asset in one transaction (a flash loan supplies and borrows it), and its exit. */
export function BoostCard({ account: a, subWallet, after, hidden }: { account: Account; subWallet: number; after: () => Promise<void>; hidden: boolean }) {
  const action = useAction(after);
  const [adapter, setAdapter] = useState<Venus | null>(null);
  const [asset, setAsset] = useState("USDC");
  const [seedText, setSeedText] = useState("");
  const [flashText, setFlashText] = useState("");
  const perms = useRead(async () => (await adapterOf("venus")).actions.permissions(subWallet), [subWallet, action.notice]);
  useEffect(() => {
    void adapterOf("venus").then(setAdapter);
  }, []);
  const markets = a.markets.filter((m) => m.underlying && m.canBorrow && m.collateralFactor > 0 && !m.hub);
  const m = markets.find((x) => x.id === asset) ?? markets[0];
  const boosted = a.markets.filter((x) => x.underlying && x.borrowed > 0n && x.supplied > 0n);
  const parse = (t: string) => {
    if (!t || !m) return 0n;
    try {
      return parseInput(t, m.decimals);
    } catch {
      return null;
    }
  };
  const seed = parse(seedText);
  const flash = parse(flashText);
  const max = adapter && m && seed !== null ? adapter.actions.maxBoost(a, m.id, seed) : 0n;
  const p = adapter && m && seed !== null && flash ? adapter.actions.previewBoost(a, m.id, seed, flash) : null;
  const am = p?.after.markets.find((x) => x.id === m?.id);
  const go = (name: string, f: (v: Venus["actions"], opts: Parameters<Parameters<typeof action.run>[1]>[0]) => Promise<{ detail?: string }>) =>
    action.run(name, async (opts) => f((await adapterOf("venus")).actions, opts), (r) => {
      setSeedText("");
      setFlashText("");
      return r.detail;
    });
  if (!m) return null;
  return (
    <Card title="Boost">
      <p className="prHint">Supply and borrow the same asset in one transaction: a flash loan adds to your supply and is repaid by borrowing it. Higher yield and higher risk; health stays at 1.1 or more.</p>
      <Chips ariaLabel="Boost market" value={m.id} onChange={(x) => { setAsset(x); setSeedText(""); setFlashText(""); }} options={markets.map((x) => ({ value: x.id, label: x.symbol }))} disabled={action.busy !== null} />
      <AmountInput value={seedText} onChange={setSeedText} symbol={m.symbol} label="From your wallet" balance={mask(hidden, `In wallet ${fmtUnits(m.wallet, m.decimals)}`)} max={m.wallet > 0n ? formatUnits(m.wallet, m.decimals) : undefined} disabled={action.busy !== null} ariaLabel={`Boost seed in ${m.symbol}`} />
      <AmountInput value={flashText} onChange={setFlashText} symbol={m.symbol} label="Borrow into the position" balance={`Up to ${fmtUnits(max, m.decimals)}`} max={max > 0n ? formatUnits(max, m.decimals) : undefined} disabled={action.busy !== null} ariaLabel={`Boost amount in ${m.symbol}`} />
      {p && am && (
        <Rows
          rows={[
            { label: `${m.symbol} after`, value: mask(hidden, `${fmtUnits(am.supplied, m.decimals)} supplied, ${fmtUnits(am.borrowed, m.decimals)} borrowed`) },
            { label: "Health factor", value: `${healthText(a.health)} → ${healthText(p.after.health)}` },
            { label: "Rates", value: `Earn ${m.supplyApy.toFixed(2)}%, pay ${m.borrowApy.toFixed(2)}% a year` },
          ]}
        />
      )}
      {p?.refusal && (
        <div className="prError" role="alert">
          <ShieldAlert size={15} /> {p.refusal}
        </div>
      )}
      {!p?.refusal && p?.warning && <p className="prHint">{p.warning}</p>}
      <button type="button" className="key primary" disabled={action.busy !== null || !p || !!p.refusal} onClick={() => void go("boost", (v, o) => v.boost(subWallet, { asset: m.id, seed: seed ?? 0n, flash: flash! }, o))}>
        {action.busy === "boost" ? <LoaderCircle size={15} className="prSpin" /> : null} Boost {m.symbol}
      </button>
      {boosted.length > 0 && (
        <div className="ppPositionActions" style={{ flexWrap: "wrap" }}>
          {boosted.map((x) => {
            const r = adapter?.actions.previewUnboost(a, x.id).refusal;
            return (
              <button key={x.id} type="button" className="key sm" title={r ?? undefined} disabled={action.busy !== null || !!r} onClick={() => void go("unboost", (v, o) => v.unboost(subWallet, { asset: x.id }, o))}>
                Close {x.symbol} Boost (repay {mask(hidden, fmtUnits(x.borrowed, x.decimals))} from the supply)
              </button>
            );
          })}
        </div>
      )}
      {perms.data && (perms.data.leverage || perms.data.gateway) && (
        <p className="prHint">
          Venus helpers that can act for this account: {[perms.data.leverage && "the leverage manager", perms.data.gateway && "the Collateral Gateway"].filter(Boolean).join(" and ")}.{" "}
          <button type="button" className="key sm" disabled={action.busy !== null} onClick={() => void go("revoke", (v, o) => v.revokePermissions(subWallet, o))}>
            Revoke
          </button>
        </p>
      )}
      <Feedback action={action} />
    </Card>
  );
}

// ------------------------------------------------------------------ Liquidity Hub

/** The Liquidity Hub: test USDT into Hub shares supplied as core collateral in one call, and back out. */
export function HubCard({ account: a, subWallet, after, hidden }: { account: Account; subWallet: number; after: () => Promise<void>; hidden: boolean }) {
  const action = useAction(after);
  const m = a.markets.find((x) => x.hub);
  const usdt = a.markets.find((x) => x.id === "USDT");
  const [mode, setMode] = useState<"in" | "out">("in");
  const [text, setText] = useState("");
  const [collateral, setCollateral] = useState(true);
  const worth = useRead(async () => (m && m.supplied + m.wallet > 0n ? (await adapterOf("venus")).actions.hubQuote(m.id, { shares: m.supplied + m.wallet }) : 0n), [m?.id, m?.supplied, m?.wallet]);
  if (!m || !m.hub) return null;
  const h = m.hub;
  let amount: bigint | null = null;
  let inputError = "";
  if (text) {
    try {
      amount = parseInput(text, h.decimals);
    } catch (e) {
      inputError = plain(e);
    }
  }
  const have = mode === "in" ? (usdt?.wallet ?? 0n) : (worth.data ?? 0n);
  const refusal = amount && amount > have ? (mode === "in" ? `This account has only ${fmtUnits(have, h.decimals)} ${h.symbol}` : `About ${fmtUnits(have, h.decimals)} ${h.symbol} is in the Hub`) : null;
  const submit = () =>
    void action.run(
      "hub",
      async (opts) => {
        const v = (await adapterOf("venus")).actions;
        if (mode === "in") return v.hubDeposit(subWallet, { asset: m.id, amount: amount!, collateral: collateral && !m.collateral }, opts);
        const total = m.supplied + m.wallet;
        const shares = amount! >= have ? "all" : ((amount! * total) / (have || 1n));
        return v.hubWithdraw(subWallet, { asset: m.id, shares }, opts);
      },
      (r) => {
        setText("");
        return r.detail;
      },
    );
  return (
    <Card title="Liquidity Hub">
      <p className="prHint">Venus&apos;s Liquidity Hub lends one asset across Venus markets and vaults. Put test {h.symbol} in and its shares go straight into the core pool, where they can back a borrow.</p>
      <Rows rows={[{ label: "In the Hub", value: mask(hidden, `${fmtUnits(m.supplied + m.wallet, m.decimals)} shares (about ${fmtUnits(worth.data ?? 0n, h.decimals)} ${h.symbol})`) }, { label: "Collateral", value: m.collateral ? `On (${Math.round(m.collateralFactor * 100)}% borrowable)` : "Off" }]} />
      <Segmented<"in" | "out"> ariaLabel="Liquidity Hub action" value={mode} onChange={(x) => { setMode(x); setText(""); }} options={[{ value: "in", label: "Put in" }, { value: "out", label: "Take out" }]} disabled={action.busy !== null} />
      <AmountInput value={text} onChange={setText} symbol={h.symbol} balance={mask(hidden, mode === "in" ? `In wallet ${fmtUnits(have, h.decimals)}` : `In the Hub about ${fmtUnits(have, h.decimals)}`)} max={have > 0n ? formatUnits(have, h.decimals) : undefined} disabled={action.busy !== null} ariaLabel={`Liquidity Hub ${mode === "in" ? "deposit" : "withdrawal"} in ${h.symbol}`} />
      {mode === "in" && !m.collateral && (
        <label className="prHint">
          <input type="checkbox" checked={collateral} onChange={(e) => setCollateral(e.target.checked)} disabled={action.busy !== null} /> Use as collateral
        </label>
      )}
      {inputError && <p className="prHint">{inputError}</p>}
      {refusal && (
        <div className="prError" role="alert">
          <ShieldAlert size={15} /> {refusal}
        </div>
      )}
      <button type="button" className="key primary" onClick={submit} disabled={action.busy !== null || !amount || !!refusal}>
        {action.busy ? <LoaderCircle size={15} className="prSpin" /> : null} {mode === "in" ? `Put ${h.symbol} in` : `Take ${h.symbol} out`}
      </button>
      <Feedback action={action} />
    </Card>
  );
}

// ------------------------------------------------------------------ interest history

/** Interest earned and paid per market since SNAP! started recording, with the recorded actions. */
export function HistoryCard({ pool, subWallet, hidden, tick }: { pool: PoolId; subWallet: number; hidden: boolean; tick: number }) {
  const { data, error, loading, reload } = useRead<Interest[]>(async () => (await adapterOf("venus")).actions.history(subWallet, pool), [subWallet, pool, tick]);
  return (
    <Card title="Interest" extra={<Reload onClick={() => void reload()} loading={loading} />}>
      <ErrorText text={error} />
      {!data && !error && <Loading text="Reading interest…" />}
      {data && data.length === 0 && <p className="prHint">Nothing supplied or borrowed in this pool yet.</p>}
      {data && data.length > 0 && (
        <Rows
          rows={data.flatMap((r) => [
            { label: `${r.symbol} interest earned`, value: r.earned === null ? "Opened before SNAP! recorded it" : mask(hidden, `${small(r.earned, r.decimals)} ${r.symbol}`) },
            ...(r.paid !== null && r.paid > 0n ? [{ label: `${r.symbol} interest paid`, value: mask(hidden, `${small(r.paid, r.decimals)} ${r.symbol}`) }] : []),
            ...(r.events.length
              ? [
                  {
                    label: `${r.symbol} last action`,
                    value: (
                      <>
                        {mask(hidden, `${r.events.at(-1)!.kind} ${fmtUnits(BigInt(r.events.at(-1)!.amount), r.decimals)} ${r.symbol}${r.events.at(-1)!.for ? " for another address" : ""}, ${new Date(r.events.at(-1)!.at).toLocaleString()}`)}
                        <TxLink hash={r.events.at(-1)!.hash} before=" · " />
                      </>
                    ),
                  },
                ]
              : []),
          ])}
        />
      )}
      <p className="prHint">Recorded on this device only, from the actions SNAP! sent: interest is the position now minus what went in.</p>
    </Card>
  );
}
