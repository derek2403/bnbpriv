"use client";
// The gas account (wallet-ui/gas.ts): a prepaid balance at the SNAP! gas station that pays network fees in BNB for
// any of the user's accounts. Profile shows the whole card (balance, top-up, the automatic switch, history); Home
// shows one row in the balance card that opens the top-up.
import { useCallback, useEffect, useState } from "react";
import { Fuel, Info, LoaderCircle, Plus } from "lucide-react";
import { ASSETS, formatAmount, parseAmount, type GasAccountView, type GasInfo, type Progress } from "@snap/utils/mock";

import { isCancel } from "./ConfirmSheet";
import Dialog from "./Dialog";
import { usd } from "./data";
import { errorText } from "./errors";
import { autoGasEnabled, setAutoGas } from "./gas";
import { mask, useHideBalances } from "./privacy";
import { cachedBalances, getSnap } from "./snap";

const USDC = ASSETS.USDC;
/** A typical transaction's fee on BNB testnet, for "about N transactions". */
const TYPICAL_FEE_BNB = 0.0003;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const STEP: Partial<Record<Progress["step"], string>> = {
  encrypting: "Hiding the amount…",
  signing: "Signing…",
  sending: "Sending…",
  confirming: "Waiting for the network…",
};

/** The last read, so Home and Profile show the balance at once while it is read again (live: signed, through Nym). */
let lastAccount: GasAccountView | null = null;
let lastInfo: GasInfo | null = null;

/** The gas account's balance and info, reloaded on demand. `error` is set when the station can't be reached. */
function useGasAccount(refresh = 0) {
  const [account, setAccount] = useState<GasAccountView | null>(lastAccount);
  const [info, setInfo] = useState<GasInfo | null>(lastInfo);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const { gas } = await getSnap().catch(() => ({ gas: null }));
    if (!gas) return;
    // Read apart: the station's info (public) still shows when the account read fails.
    const [a, i] = await Promise.allSettled([gas.account(), gas.info()]);
    if (i.status === "fulfilled") {
      lastInfo = i.value;
      setInfo(i.value);
    }
    if (a.status === "fulfilled") {
      lastAccount = a.value;
      setAccount(a.value);
      setError("");
    } else if (i.status !== "fulfilled" || i.value.enabled) {
      setError(errorText(a.reason, "Couldn't read the gas account"));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, refresh]);
  /** The station says it is switched off (or can't read its book): no top-ups or fees until it is back. */
  const available = info?.enabled !== false;
  return { account, info, error, available, load };
}

/** "About 40 transactions" from the balance and the station's BNB price and fee. */
function coverage(balanceUsd: number, info: GasInfo | null): string | null {
  if (!info?.bnbUsd || balanceUsd <= 0) return null;
  const perTx = TYPICAL_FEE_BNB * info.bnbUsd * (1 + info.feeBps / 10_000);
  const n = Math.floor(balanceUsd / perTx);
  return n >= 1 ? `About ${n.toLocaleString("en-US")} transaction${n === 1 ? "" : "s"}` : null;
}

/** The top-up form: an amount of private USDC sent to the station. */
function TopUpForm({ info, done }: { info: GasInfo | null; done: () => void }) {
  const { hidden } = useHideBalances();
  const [amount, setAmount] = useState("");
  const [available, setAvailable] = useState<bigint | null>(() => cachedBalances({ kind: "main", address: "0x" })?.find((b) => b.asset === "USDC")?.amount ?? null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("");
  const [error, setError] = useState("");
  const [cancelled, setCancelled] = useState(false);
  const [notice, setNotice] = useState("");
  const min = info?.minTopUp ?? 0n;

  const [read, setRead] = useState(0);
  useEffect(() => {
    let live = true;
    void getSnap()
      .then((s) => s.balances.private())
      .then((b) => live && setAvailable(b.find((x) => x.asset === "USDC")?.amount ?? 0n))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [read]);

  async function submit() {
    setError("");
    setNotice("");
    setCancelled(false);
    let value: bigint;
    try {
      value = parseAmount(amount.trim().replace(/,/g, ""), USDC.decimals);
      if (value <= 0n) throw new Error("Enter an amount above zero");
      if (min > 0n && value < min) throw new Error(`The smallest top-up is ${formatAmount(min, USDC.decimals, 2)} USDC`);
      if (available !== null && value > available) throw new Error("That's more USDC than your private balance holds");
    } catch (e) {
      setError(errorText(e));
      return;
    }
    setBusy(true);
    try {
      const { gas } = await getSnap();
      // The core gives the top-up its own confirmation sheet.
      const r = await gas.topUp(value, { onProgress: (p: Progress) => setStep(p.detail ?? STEP[p.step] ?? "Working…") });
      setAmount("");
      setRead((n) => n + 1);
      setNotice(
        r.credited
          ? `Added ${formatAmount(value, USDC.decimals, 2)} USDC to your gas account`
          : `Sent ${formatAmount(value, USDC.decimals, 2)} USDC. The station credits it in a moment; the balance updates when it has.`,
      );
      done();
    } catch (e) {
      if (isCancel(e)) setCancelled(true);
      else setError(errorText(e));
    } finally {
      setBusy(false);
      setStep("");
    }
  }

  return (
    <form
      className="gasForm"
      aria-label="Top up the gas account"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label className="gasField">
        <span>
          Amount
          {available !== null && <em>Private balance {mask(hidden, `${formatAmount(available, USDC.decimals, 2)} USDC`)}</em>}
        </span>
        <span className="gasInput">
          <input inputMode="decimal" placeholder="5.00" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={busy} aria-label="Amount of USDC for the gas account" />
          {available !== null && available > 0n && (
            <button type="button" className="gasMax" onClick={() => setAmount(formatAmount(available, USDC.decimals, 6).replace(/,/g, ""))} disabled={busy}>
              Max
            </button>
          )}
          <b>USDC</b>
        </span>
      </label>
      <div className="gasQuick" role="group" aria-label="Quick amounts">
        {["2", "5", "10"].map((v) => (
          <button key={v} type="button" className="asSmallButton" onClick={() => setAmount(v)} disabled={busy}>
            {v} USDC
          </button>
        ))}
      </div>
      <p className="gasHint">
        <Info size={13} aria-hidden /> Sent privately from your USDC: the amount is encrypted. The station then pays BNB network fees for any of your accounts
        {info ? `, at the BNB price plus ${info.feeBps / 100}%` : ""}.
      </p>
      {error && <p className="asError" role="alert">{error}</p>}
      {cancelled && (
        <p className="gasHint" role="status">
          <Info size={13} aria-hidden /> Cancelled. Nothing was sent.
        </p>
      )}
      {notice && (
        <p className="gasDone" role="status">
          {notice}
        </p>
      )}
      <button type="submit" className="asSmallButton dark gasSubmit" disabled={busy || !amount.trim()}>
        {busy ? (
          <>
            <LoaderCircle size={14} className="prSpin" /> {step || "Topping up…"}
          </>
        ) : (
          "Top up"
        )}
      </button>
    </form>
  );
}

/** Profile: the whole gas account. */
export default function GasCard({ refresh = 0, changed }: { refresh?: number; changed?: () => void }) {
  const { hidden } = useHideBalances();
  const { account, info, error, available, load } = useGasAccount(refresh);
  const [topping, setTopping] = useState(false);
  const [auto, setAuto] = useState(true);
  const [labels, setLabels] = useState<Record<string, string>>({});
  useEffect(() => setAuto(autoGasEnabled()), []);

  // Local names for the accounts the history mentions: never sent anywhere.
  useEffect(() => {
    let live = true;
    void (async () => {
      const snap = await getSnap();
      const names: Record<string, string> = { [snap.keys.address().toLowerCase()]: "Main account" };
      const [subs, receives] = await Promise.all([snap.subWallets.list().catch(() => []), snap.payments.receiveAddresses().catch(() => [])]);
      for (const w of subs) names[w.address.toLowerCase()] = w.label;
      for (const r of receives) names[r.address.toLowerCase()] = r.label ? `One-time address “${r.label}”` : `One-time address ${r.index + 1}`;
      if (live) setLabels(names);
    })().catch(() => undefined);
    return () => {
      live = false;
    };
  }, [refresh]);

  const balance = account?.balanceUsd ?? 0;
  const cover = coverage(balance, info);
  const history = [...(account?.history ?? [])].sort((a, b) => b.at - a.at);

  return (
    <section className="dkCard dkSettings gasCard" aria-label="Gas account">
      <span className="dkLabel">Gas account</span>
      <div className="gasTop">
        <span className="gasIcon" aria-hidden>
          <Fuel size={20} />
        </span>
        <span className="gasSummary">
          <strong className="gasBalance">{available ? (account ? mask(hidden, usd(balance)) : "…") : "Not available"}</strong>
          <small>
            {available
              ? `${cover ? `${cover} · ` : ""}Pays network fees on any of your accounts`
              : "The SNAP! gas station is off right now: each account pays its own network fees in BNB"}
          </small>
        </span>
        <button type="button" className="asSmallButton dark" onClick={() => setTopping((t) => !t)} disabled={!available} aria-expanded={topping}>
          <Plus size={14} aria-hidden /> Top up
        </button>
      </div>
      {error && <p className="asError" role="alert">{error}</p>}
      {account && account.pending > 0 && (
        <p className="gasHint" role="status">
          <Info size={13} aria-hidden /> {account.pending === 1 ? "A top-up is" : `${account.pending} top-ups are`} on the way: the station credits it once the
          network confirms it.
        </p>
      )}
      {topping && (
        <div className="gasTopUp">
          <TopUpForm
            info={info}
            done={() => {
              void load();
              changed?.();
            }}
          />
        </div>
      )}
      <button
        type="button"
        role="switch"
        aria-checked={auto}
        onClick={() => {
          const next = !auto;
          setAuto(next);
          setAutoGas(next);
        }}
      >
        <span className="gasSwitchText">
          Cover network fees automatically
          <small>{auto ? "When an account has too little BNB, the gas account sends what the transaction needs" : "Off: each account pays its own network fees in BNB"}</small>
        </span>
        <span className={`dkSwitch ${auto ? "on" : ""}`} aria-hidden />
      </button>
      <details className="gasHistory">
        <summary>History{history.length ? ` (${history.length})` : ""}</summary>
        {history.length === 0 ? (
          <p className="gasHint">Nothing yet. Top-ups and the fees the station pays show here.</p>
        ) : (
          <ul>
            {history.map((h) => {
              const amount = h.usd;
              const who = h.to ? (labels[h.to.toLowerCase()] ?? h.account?.label ?? short(h.to)) : undefined;
              return (
                <li key={`${h.hash}:${h.at}`}>
                  <span>
                    <b>{h.kind === "topup" ? "Top up" : `Network fee${who ? ` for ${who}` : ""}`}</b>
                    <small>{new Date(h.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</small>
                  </span>
                  <em className={h.kind === "topup" ? "gain" : ""}>{mask(hidden, `${h.kind === "topup" ? "+" : "−"}${usd(amount)}`)}</em>
                </li>
              );
            })}
          </ul>
        )}
      </details>
    </section>
  );
}

/** Home: one row in the balance card, the gas account's balance with a Top up that opens the form. */
export function GasRow({ refresh = 0, changed }: { refresh?: number; changed?: () => void }) {
  const { hidden } = useHideBalances();
  const { account, info, available, error, load } = useGasAccount(refresh);
  const [open, setOpen] = useState(false);
  if (!available) return null;
  // Not read yet (or the station can't be reached right now): no balance, just the way to top up.
  const balance = account ? mask(hidden, usd(account.balanceUsd)) : error ? null : "…";
  return (
    <div className="gasRow">
      <Fuel size={16} aria-hidden />
      <span>
        Gas account{balance !== null && ` · ${balance}`}
        <small>{account && account.balanceUsd > 0 ? " pays network fees on all your accounts" : " top up once, pay fees on all your accounts"}</small>
      </span>
      <button type="button" onClick={() => setOpen(true)}>
        Top up
      </button>
      {open && (
        <Dialog title="Top up gas account" close={() => setOpen(false)}>
          <p className="asNote">
            Balance {account ? mask(hidden, usd(account.balanceUsd)) : "…"}. The SNAP! gas station pays network fees in BNB for your main account, every
            sub-wallet and one-time address from this balance.
          </p>
          <TopUpForm
            info={info}
            done={() => {
              void load();
              changed?.();
            }}
          />
        </Dialog>
      )}
    </div>
  );
}
