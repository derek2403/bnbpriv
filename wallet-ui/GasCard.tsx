"use client";
// The gas account (wallet-ui/gas.ts): a prepaid balance at the SNAP! gas station that pays network fees for the main
// account when it runs low on BNB, and for an account when it holds no USDC, WBNB or BNB to pay with. Profile shows the whole card (balance, top-up, the automatic switch, history); Home
// shows one row in the balance card that opens the top-up.
import { useCallback, useEffect, useId, useState, useSyncExternalStore } from "react";
import { Fuel, Info, LoaderCircle, Lock, Plus, Undo2 } from "lucide-react";
import { ASSETS, formatAmount, parseAmount, type GasAccountView, type GasHistoryItem, type GasInfo, type GasTopUpResult, type Progress } from "@snap/utils/mock";

import { isCancel } from "./ConfirmSheet";
import Dialog from "./Dialog";
import Explain from "./Explain";
import { usd } from "./data";
import { errorText } from "./errors";
import { TokenIcon } from "./Icons";
import { Gauge } from "./Objects";
import { autoGasEnabled, LOW_GAS_WEI, noteGasCredit, noteGasInfo, noteMainGas, setAutoGas } from "./gas";
import { mask, useHideBalances } from "./privacy";
import { cachedBalances, getSnap } from "./snap";
import TxLink from "./TxLink";
import { quickList } from "./apps/fastOpen";
import { reloadPlans } from "./accountStore";

const USDC = ASSETS.USDC;
/**
 * Gas of a typical main-account transaction (an encrypted transfer or relay deposit, ~600k to 700k on testnet) plus the
 * station's own transfer for its drip, for "about N transactions" at the network's price when the history has no fees.
 */
const TYPICAL_GAS = 700_000 + 100_000;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const STEP: Partial<Record<Progress["step"], string>> = {
  encrypting: "Hiding the amount…",
  signing: "Signing…",
  sending: "Sending…",
  confirming: "Waiting for the network…",
};

// ------------------------------------------------------------------ the one gas store
//
// Profile's card and Home's row read the same module store, so they always show the same credit. A read after an
// action (a top-up) keeps the last value on screen with "Updating…", never a fresh "$0.00"; a top-up the station
// credited sets the credit from its signed answer at once.

interface GasState {
  /** The main address these values belong to (another wallet unlocked on this page starts empty). */
  owner: string;
  account: GasAccountView | null;
  info: GasInfo | null;
  error: string;
  /** When the account was last read (ms since epoch), 0: never. */
  readAt: number;
  /** A read after an action is under way: the last value shows with "Updating…". */
  updating: boolean;
  /** A top-up went out that the station hasn't credited yet: "Credit: updating…" until it has (at most 2 min). */
  awaitingCredit: boolean;
}
const EMPTY_GAS: GasState = { owner: "", account: null, info: null, error: "", readAt: 0, updating: false, awaitingCredit: false };
let gasState: GasState = EMPTY_GAS;
const gasListeners = new Set<() => void>();
function setGas(patch: Partial<GasState>) {
  gasState = { ...gasState, ...patch };
  for (const l of [...gasListeners]) l();
}
const subscribeGas = (l: () => void) => {
  gasListeners.add(l);
  return () => void gasListeners.delete(l);
};
const getGas = () => gasState;
const getServerGas = () => EMPTY_GAS;

/**
 * The credit a credited top-up reported (the station signs it): a read soon after that shows less, with no fee paid
 * since to explain it, is a read from before the credit and doesn't replace it.
 */
let creditFloor: { usd: number; at: number } | null = null;
const FLOOR_FOR_MS = 60_000;
/** While waiting for a credit: re-read this often, for at most CREDIT_WAIT_MS. */
const CREDIT_EVERY_MS = 10_000;
const CREDIT_WAIT_MS = 120_000;
let creditTimer: ReturnType<typeof setTimeout> | undefined;

function ownedBy(main: string) {
  if (main === gasState.owner) return;
  clearTimeout(creditTimer);
  creditFloor = null;
  gasState = { ...EMPTY_GAS, owner: main };
}

/** A read just answered: kept unless it is older than a credit the station already confirmed. */
function takeRead(a: GasAccountView): GasAccountView {
  const f = creditFloor;
  if (!f || Date.now() - f.at > FLOOR_FOR_MS) return a;
  const spentSince = a.history.some((h) => h.kind !== "topup" && h.at >= f.at);
  if (spentSince || a.balanceUsd >= f.usd - 0.005) {
    creditFloor = null;
    return a;
  }
  return { ...a, balanceUsd: f.usd, balance: BigInt(Math.round(f.usd * 1e6)) };
}

let gasFlight: Promise<void> | null = null;
/** Reads the gas account and the station's info (one read at a time, shared by every screen). */
function loadGas(): Promise<void> {
  if (gasFlight) return gasFlight;
  const flight = (async () => {
    const snap = await getSnap().catch(() => null);
    if (!snap) return;
    let main: string;
    try {
      main = snap.keys.address().toLowerCase();
    } catch {
      return; // locked
    }
    ownedBy(main);
    // Read apart: the station's info (public) still shows when the account read fails.
    const [a, i] = await Promise.allSettled([snap.gas.account(), snap.gas.info()]);
    if (gasState.owner !== main) return;
    const patch: Partial<GasState> = {};
    if (i.status === "fulfilled") {
      patch.info = i.value;
      noteGasInfo(i.value);
    }
    if (a.status === "fulfilled") {
      patch.account = takeRead(a.value);
      noteGasCredit(a.value.balance);
      patch.readAt = Date.now();
      patch.error = "";
    } else if (i.status !== "fulfilled" || i.value.enabled) {
      patch.error = errorText(a.reason, "Couldn't read the gas account");
    }
    setGas(patch);
  })().finally(() => {
    gasFlight = null;
  });
  gasFlight = flight;
  return flight;
}

/** A read after an action: the screens show the last value with "Updating…" until it answers. */
async function reloadAfterAction(): Promise<void> {
  setGas({ updating: true });
  try {
    await loadGas();
    // A read already running when the action ended may predate it: one more.
    await loadGas();
  } finally {
    setGas({ updating: false });
  }
}

/**
 * After a top-up the station answered. Credited: its signed balance shows at once, then a read confirms it and each
 * account's fee line is read again. Not credited yet: "Credit: updating…", re-read every 10 s for up to 2 min.
 */
function afterTopUp(r: GasTopUpResult) {
  clearTimeout(creditTimer);
  if (r.credited && r.balanceUsd !== undefined && gasState.account) {
    creditFloor = { usd: r.balanceUsd, at: Date.now() };
    setGas({ account: { ...gasState.account, balanceUsd: r.balanceUsd, balance: BigInt(Math.round(r.balanceUsd * 1e6)) }, awaitingCredit: false });
  } else if (r.credited && r.balanceUsd !== undefined) {
    creditFloor = { usd: r.balanceUsd, at: Date.now() };
  }
  if (!r.credited) {
    const before = gasState.account?.balanceUsd ?? 0;
    const until = Date.now() + CREDIT_WAIT_MS;
    setGas({ awaitingCredit: true });
    const check = () => {
      void loadGas().then(() => {
        const a = gasState.account;
        const done = !!a && a.pending === 0 && a.balanceUsd > before;
        if (done || Date.now() >= until) {
          setGas({ awaitingCredit: false });
          reloadPlans();
          return;
        }
        creditTimer = setTimeout(check, CREDIT_EVERY_MS);
      });
    };
    creditTimer = setTimeout(check, CREDIT_EVERY_MS);
  }
  void reloadAfterAction().then(() => reloadPlans());
}

/**
 * The gas account's balance and info, from the one store. `error` is set when the station can't be reached. Nothing
 * is read until `ready` (Home holds it back until the private balance has answered, apps/pacing.ts).
 */
export function useGasAccount(refresh = 0, ready = true) {
  const s = useSyncExternalStore(subscribeGas, getGas, getServerGas);
  const load = useCallback(() => loadGas(), []);
  useEffect(() => {
    if (ready) void loadGas();
  }, [refresh, ready]);
  /** The station says it is switched off (or can't read its book): no top-ups or fees until it is back. */
  const available = s.info?.enabled !== false;
  return { account: s.account, info: s.info, error: s.error, updating: s.updating, awaitingCredit: s.awaitingCredit, available, load };
}

/** "Updating…" with a small spinner, beside a value being read again after an action. */
function Updating() {
  return (
    <span className="gasUpdating" role="status" style={{ display: "inline-flex", alignItems: "center", gap: 4, marginLeft: 6, fontSize: "0.85em", opacity: 0.75 }}>
      <LoaderCircle size={12} className="prSpin" aria-hidden /> Updating…
    </span>
  );
}

/**
 * The fuel gauge reads full at this much credit (the largest quick top-up): $2.40 shows a quarter, under $1.50 the
 * reading turns coral. It is a picture of the credit next to the real number, never the number itself.
 */
const GAUGE_FULL_USD = 10;
const gaugeFill = (usdCredit: number) => Math.max(0, Math.min(1, usdCredit / GAUGE_FULL_USD));

/** The gas account as a fuel gauge (aria-hidden; the credit is plain text beside it). Off or unread: empty, no reading. */
function GasGauge({ credit, available, size, sweep = true }: { credit: number | null; available: boolean; size: number; sweep?: boolean }) {
  const shown = available && credit !== null;
  return (
    <Gauge
      className="gasGauge"
      size={size}
      sweep={sweep}
      value={shown ? gaugeFill(credit) : 0}
      reading={!available ? "OFF" : credit === null ? "…" : usd(credit)}
    />
  );
}

const BNB = ASSETS.BNB;
/** Public balances come in the asset's units (6 decimals for BNB); the gas helpers count wei. */
const toWei = (amount: bigint) => amount * 10n ** BigInt(BNB.underlyingDecimals - BNB.decimals);
const bnbText = (amount: bigint) => `${formatAmount(amount, BNB.decimals, 4)} BNB`;

/** The last read of the main account's public BNB, so the row shows it at once on the next render. */
let lastGas: bigint | undefined;

/**
 * The main account's public BNB (native tBNB, plus any WBNB), which pays its own network fees: undefined until read.
 * Never throws; a failed read keeps the last value.
 */
function useMainGas(refresh = 0, ready = true): { amount: bigint | undefined; error: boolean } {
  const [amount, setAmount] = useState<bigint | undefined>(lastGas);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!ready) return;
    let live = true;
    void getSnap()
      .then((s) => s.balances.public())
      .then((list) => {
        const bnb = list.find((b) => b.asset === "BNB")?.amount ?? 0n;
        lastGas = bnb;
        noteMainGas(toWei(bnb));
        if (live) {
          setAmount(bnb);
          setError(false);
        }
      })
      // A failed read keeps the last value; with none, the line says it couldn't be read (never blank).
      .catch(() => live && setError(true));
    return () => {
      live = false;
    };
  }, [refresh, ready]);
  return { amount, error };
}

/**
 * The two things that pay network fees, as two values side by side, each with one line on what it does (and a warning
 * when it is low, off or unused). How each one works is one tap away.
 */
function GasSources({ bnb, bnbError, credit, available }: { bnb: bigint | undefined; bnbError?: boolean; credit: string; available: boolean }) {
  const { hidden } = useHideBalances();
  const auto = autoGasEnabled();
  const low = bnb !== undefined && toWei(bnb) < LOW_GAS_WEI;
  // Always a value: the amount, "reading…" while it is read, or "couldn't be read just now" (never a blank line).
  const bnbShown = bnb !== undefined ? mask(hidden, bnbText(bnb)) : bnbError ? "couldn't be read just now" : "reading…";
  return (
    <div className="gasSources">
      <dl className="gasStats">
        <div>
          <dt>
            BNB at your address<span className="gasSaid">: </span>
          </dt>
          <dd>
            <strong>{bnbShown}</strong>
            <small className={low ? "gasWarn" : undefined}>{low ? "Running low" : "Pays your main account's fees first"}</small>
          </dd>
        </div>
        <div>
          <dt>
            Gas account credit<span className="gasSaid">: </span>
          </dt>
          <dd>
            <strong>{available ? credit : "off right now"}</strong>
            <small className={available && auto ? undefined : "gasWarn"}>
              {!available ? "The SNAP! gas station is off" : auto ? "Pays when BNB is short, after asking you" : "Not used: Cover network fees automatically is off"}
            </small>
          </dd>
        </div>
      </dl>
      <Explain summary="How these pay network fees">
        <p>
          <b>BNB at your address.</b> Public tBNB in your main account (the free test tokens include some). Your main account pays its own fees with it
          first{low ? ", but it is running low" : ""}.
        </p>
        <p>
          <b>Gas account credit.</b> Prepaid with private USDC. With Cover network fees automatically on, it pays network fees for your main account when it
          is short on BNB, and for your accounts when they hold no USDC, WBNB or BNB to pay with, after asking you (then the SNAP! server learns the account
          is yours).{auto ? "" : " That switch is off, so your credit isn't used."}
        </p>
      </Explain>
    </div>
  );
}

/**
 * What one transaction really costs the gas account, in USD: the median of its recent network fees (drips and
 * sponsored transactions, from its own history), else a typical main-account transaction at the network's gas price
 * now (GasInfo.gasPriceWei) with the station's fee. Null when neither is known.
 */
export function perTransactionUsd(history: readonly GasHistoryItem[], info: Pick<GasInfo, "bnbUsd" | "feeBps" | "gasPriceWei"> | null): number | null {
  const recent = history.filter((h) => h.kind === "drip" || h.kind === "sponsor").slice(0, 10).map((h) => h.usd).filter((u) => u > 0).sort((a, b) => a - b);
  if (recent.length >= 2) return recent[Math.floor(recent.length / 2)]!;
  if (!info?.bnbUsd || !info.gasPriceWei) return null;
  return (Number(info.gasPriceWei) * TYPICAL_GAS * info.bnbUsd * (1 + info.feeBps / 10_000)) / 1e18;
}

/** "About 40 transactions at recent costs" from the balance and the real per-transaction cost. */
export function coverage(balanceUsd: number, history: readonly GasHistoryItem[], info: Pick<GasInfo, "bnbUsd" | "feeBps" | "gasPriceWei"> | null): string | null {
  const perTx = perTransactionUsd(history, info);
  if (!perTx || balanceUsd <= 0) return null;
  const n = Math.floor(balanceUsd / perTx);
  return n >= 1 ? `About ${n.toLocaleString("en-US")} transaction${n === 1 ? "" : "s"} at ${usd(perTx)} each` : null;
}

/** A history entry in plain words: what it was, and its amount ("+$5.00 · $1.38 repaid the advance"). */
export function historyText(h: GasHistoryItem, who: string | undefined): { title: string; detail?: string; amount: string; gain: boolean } {
  const dollars = usd(h.usd);
  switch (h.kind) {
    case "topup":
      return {
        title: "Top up",
        ...(h.repaid ? { detail: `${usd(Number(h.repaid) / 1e6)} repaid the advance` } : {}),
        amount: `+${dollars}${h.repaid ? ` · ${usd(Number(h.repaid) / 1e6)} repaid the advance` : ""}`,
        gain: true,
      };
    case "advance":
      return { title: "Advance for your first top-up", detail: "BNB the gas station sent your main account for the top-up's own fee, repaid from it", amount: `−${dollars}`, gain: false };
    case "sponsor":
      return { title: `Network fee for ${who ?? "an account"}`, detail: "A transaction SNAP! sent for it, paid from your gas account", amount: `−${dollars}`, gain: false };
    default:
      return { title: `Network fee for ${who ?? "an account"}`, detail: "BNB the gas station sent it first", amount: `−${dollars}`, gain: false };
  }
}

/** "up to 0.003 tBNB": the most one advance sends (GasInfo.maxAdvanceWei; the station's default when absent). */
function advanceText(info: GasInfo | null): string {
  const wei = info?.maxAdvanceWei ?? 3_000_000_000_000_000n;
  return `${formatAmount(wei, 18, 4)} tBNB`;
}

/**
 * "Added 5.00 USDC to your gas account", or, when part of it repaid the station's advance first (the station credits
 * the rest), "Added 4.62 USDC to your gas account (0.38 USDC repaid the gas station's advance)". The repaid part comes
 * from the station's answer when the core passes it on, else from the credit before and after.
 */
function addedText(value: bigint, r: GasTopUpResult, beforeUsd: number | undefined): string {
  const amount = r.amount ?? value;
  let repaid = r.repaid ?? 0n;
  if (!repaid && beforeUsd !== undefined && r.balanceUsd !== undefined) {
    const added = BigInt(Math.max(0, Math.round((r.balanceUsd - beforeUsd) * 1e6)));
    // Only a clear shortfall (over a cent) counts: rounding is not an advance.
    if (added + 10_000n < amount) repaid = amount - added;
  }
  const fmt = (v: bigint) => formatAmount(v, USDC.decimals, 2);
  if (repaid > 0n && repaid <= amount) return `Added ${fmt(amount - repaid)} USDC to your gas account (${fmt(repaid)} USDC repaid the gas station's advance)`;
  return `Added ${fmt(amount)} USDC to your gas account`;
}

/**
 * The top-up form: an amount of private USDC sent to the station. The amount, its unit and the quick amounts come first,
 * then one line each on what matters before the sheet, and one button that opens the sheet to review.
 */
function TopUpForm({ info, perTx = null, done }: { info: GasInfo | null; perTx?: number | null; done: () => void }) {
  const { hidden } = useHideBalances();
  const [amount, setAmount] = useState("");
  const [available, setAvailable] = useState<bigint | null>(() => cachedBalances({ kind: "main", address: "0x" })?.find((b) => b.asset === "USDC")?.amount ?? null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("");
  const [error, setError] = useState("");
  const [cancelled, setCancelled] = useState(false);
  const [notice, setNotice] = useState("");
  const [noticeHash, setNoticeHash] = useState<string>();
  // Sent, not confirmed yet: the top-up's transaction (live).
  const [pending, setPending] = useState<string>();
  const min = info?.minTopUp ?? 0n;
  const amountId = useId();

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
    setNoticeHash(undefined);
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
    // The credit before, for what this top-up really added (an advance owed is repaid from it first).
    const before = gasState.account?.balanceUsd;
    try {
      const { gas } = await getSnap();
      // The core gives the top-up its own confirmation sheet.
      const r = await gas.topUp(value, {
        onProgress: (p: Progress) => {
          setStep(p.detail ?? STEP[p.step] ?? "Working…");
          if (p.hash) setPending(p.hash);
        },
      });
      setAmount("");
      setRead((n) => n + 1);
      setNoticeHash(r.hash);
      setNotice(
        r.credited
          ? addedText(value, r, before)
          : `Sent ${formatAmount(value, USDC.decimals, 2)} USDC. The station credits it in a moment.`,
      );
      // The one store: the credit the station signed shows at once on Home and Profile, then a read confirms it.
      afterTopUp(r);
      done();
    } catch (e) {
      if (isCancel(e)) setCancelled(true);
      else setError(errorText(e));
    } finally {
      setBusy(false);
      setStep("");
      setPending(undefined);
    }
  }

  // "≈ 44 more transactions": what the amount typed buys at the real per-transaction cost, when that is known.
  const typed = Number(amount.trim().replace(/,/g, ""));
  const more = perTx && Number.isFinite(typed) && typed > 0 ? Math.floor(typed / perTx) : 0;

  return (
    <form
      className="gasForm"
      aria-label="Top up the gas account"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="gasField">
        <label className="fieldLabel" htmlFor={amountId}>
          Top up with private USDC
        </label>
        <div className="amountWell gasBox">
          <div className="amountTop">
            <input
              id={amountId}
              className="gasAmount"
              inputMode="decimal"
              placeholder="0"
              autoComplete="off"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              disabled={busy}
              aria-label="Amount of USDC for the gas account"
            />
            <b className="gasUnit">
              <span aria-hidden>
                <TokenIcon symbol="USDC" size={26} />
              </span>
              USDC
            </b>
          </div>
          <div className="amountFoot gasUnder">
            <span>{more > 0 ? `≈ ${more.toLocaleString("en-US")} more transaction${more === 1 ? "" : "s"}` : ""}</span>
            <span className="gasAvail">
              Private balance {available !== null ? mask(hidden, formatAmount(available, USDC.decimals, 2)) : "…"}
              {available !== null && available > 0n && (
                <button
                  type="button"
                  className="key sm gasMax"
                  onClick={() => setAmount(formatAmount(available, USDC.decimals, 6).replace(/,/g, ""))}
                  disabled={busy}
                >
                  Max
                </button>
              )}
            </span>
          </div>
        </div>
      </div>
      <div className="seg full gasQuick" role="group" aria-label="Quick amounts">
        {["2", "5", "10"].map((v) => (
          <button key={v} type="button" aria-pressed={amount.trim() === v} onClick={() => setAmount(v)} disabled={busy}>
            {v} USDC
          </button>
        ))}
      </div>
      {/* What matters before the sheet, one line each; the sheet then says the exact fee and who pays it. */}
      <dl className="gasFacts">
        <div>
          <dt>
            <span className="ico mint" aria-hidden>
              <Lock />
            </span>
            Privacy
          </dt>
          <dd>Sent privately: the amount is encrypted</dd>
        </div>
        {info && (
          <div>
            <dt>
              <span className="ico butter" aria-hidden>
                <Fuel />
              </span>
              Station price
            </dt>
            <dd>BNB price plus {info.feeBps / 100}% on fees it pays</dd>
          </div>
        )}
        <div>
          <dt>
            <span className="ico sky" aria-hidden>
              <Undo2 />
            </span>
            If you have no BNB
          </dt>
          <dd>The station can advance up to {advanceText(info)} for this fee, repaid from this top-up</dd>
        </div>
      </dl>
      <Explain summary="What a top-up pays for">
        <p>
          Sent privately from your USDC: the amount is encrypted. With Cover network fees automatically on, the station then pays network fees for your main
          account and, when they can&apos;t pay themselves, your accounts{info ? `, at the BNB price plus ${info.feeBps / 100}%` : ""}.
        </p>
        <p>
          No BNB at your address? With that switch on, the station can advance a little BNB (up to {advanceText(info)}, once a day) for this top-up&apos;s
          own fee and takes it back from the top-up.
        </p>
      </Explain>
      {error && <p className="asError" role="alert">{error}</p>}
      {cancelled && (
        <p className="gasHint" role="status">
          <Info size={13} aria-hidden /> Cancelled. Nothing was sent.
        </p>
      )}
      {notice && (
        <p className="gasDone" role="status">
          {notice}
          <TxLink hash={noticeHash} before=" " />
        </p>
      )}
      {busy && <TxLink hash={pending} label="Sent: view it on BscScan" />}
      <button type="submit" className="key primary lg wide gasSubmit" disabled={busy || !amount.trim()}>
        {busy ? (
          <>
            <LoaderCircle size={16} className="prSpin" aria-hidden /> {step || "Topping up…"}
          </>
        ) : (
          "Review top-up"
        )}
      </button>
    </form>
  );
}

/** Profile: the whole gas account. */
export default function GasCard({ refresh = 0, changed }: { refresh?: number; changed?: () => void }) {
  const { hidden } = useHideBalances();
  const { account, info, error, available, updating, awaitingCredit } = useGasAccount(refresh);
  const { amount: bnb, error: bnbError } = useMainGas(refresh);
  const [topping, setTopping] = useState(false);
  const [auto, setAuto] = useState(true);
  const [labels, setLabels] = useState<Record<string, string>>({});
  // The history's names are read only once it is opened: the one-time addresses' list reads each one's status.
  const [historyOpen, setHistoryOpen] = useState(false);
  useEffect(() => setAuto(autoGasEnabled()), []);

  // Local names for the accounts the history mentions: never sent anywhere.
  useEffect(() => {
    if (!historyOpen) return;
    let live = true;
    void (async () => {
      const snap = await getSnap();
      const names: Record<string, string> = { [snap.keys.address().toLowerCase()]: "Main account" };
      // Live: the sub-wallets' names from the local records, with no balance read for each.
      const quick = await quickList().catch(() => null);
      const [subs, receives] = await Promise.all([
        (quick?.all ? quick.all() : snap.subWallets.list()).catch(() => []),
        snap.payments.receiveAddresses().catch(() => []),
      ]);
      for (const w of subs) names[w.address.toLowerCase()] = w.label;
      for (const r of receives) names[r.address.toLowerCase()] = r.label ? `One-time address “${r.label}”` : `One-time address ${r.index + 1}`;
      if (live) setLabels(names);
    })().catch(() => undefined);
    return () => {
      live = false;
    };
  }, [refresh, historyOpen]);

  const balance = account?.balanceUsd ?? 0;
  const history = [...(account?.history ?? [])].sort((a, b) => b.at - a.at);
  const cover = coverage(balance, history, info);

  return (
    <section id="gas-account" className="dkCard dkSettings gasCard" aria-label="Gas account">
      <div className="gasHead">
        <span className="dkLabel">Gas account</span>
        <button type="button" className="key sm primary" onClick={() => setTopping((t) => !t)} disabled={!available} aria-expanded={topping}>
          <Plus size={15} aria-hidden /> Top up
        </button>
      </div>
      <div className="gasTop">
        <GasGauge credit={account ? balance : null} available={available} size={0.82} />
        <span className="gasSummary">
          <strong className="gasBalance">{available ? (account ? mask(hidden, usd(balance)) : "…") : "Not available"}</strong>
          <small>
            {!available
              ? "The SNAP! gas station is off right now: accounts pay their network fees in USDC, WBNB or BNB; your main account in BNB"
              : awaitingCredit
                ? "Credit: updating…"
                : // "About 21 transactions" would give the credit away while balances are hidden.
                  `Credit${cover && !hidden ? ` · ${cover}` : ""}`}
            {available && account && (updating || awaitingCredit) && <Updating />}
          </small>
        </span>
        <GasSources bnb={bnb} bnbError={bnbError} credit={account ? mask(hidden, usd(balance)) : "…"} available={available} />
      </div>
      {error && <p className="asError" role="alert">{error}</p>}
      {account && account.pending > 0 && (
        <p className="gasHint" role="status">
          <Info size={13} aria-hidden /> {account.pending === 1 ? "A top-up is" : `${account.pending} top-ups are`} on the way: the station credits it once the
          network confirms it.
        </p>
      )}
      {account?.debt !== undefined && account.debt > 0n && (
        <p className="gasHint" role="status">
          <Info size={13} aria-hidden /> The gas station advanced {mask(hidden, usd(Number(account.debt) / 1e6))} of BNB to your main account for a
          top-up&apos;s fee: your next top-up repays it first.
        </p>
      )}
      {topping && (
        <div className="gasTopUp">
          <TopUpForm info={info} perTx={perTransactionUsd(history, info)} done={() => changed?.()} />
        </div>
      )}
      <button
        type="button"
        role="switch"
        aria-checked={auto}
        className="gasSwitch"
        onClick={() => {
          const next = !auto;
          setAuto(next);
          setAutoGas(next);
          // Each account's "Network fees: …" line may change with it (the gas account pays, or no one).
          reloadPlans();
        }}
      >
        <span className="gasSwitchText">
          Cover network fees automatically
          <small>
            {auto
              ? "Your gas account pays your main account's fees when it is short on BNB, and an account's fee when the account can't pay, after asking you"
              : "Off: your main account pays its own fees in BNB; accounts pay in USDC, WBNB or BNB. Your gas credit isn't used."}
          </small>
        </span>
        <span className={`dkSwitch ${auto ? "on" : ""}`} aria-hidden />
      </button>
      <details className="gasHistory" onToggle={(e) => e.currentTarget.open && setHistoryOpen(true)}>
        <summary>History{history.length ? ` (${history.length})` : ""}</summary>
        {history.length === 0 ? (
          <p className="gasHint">Nothing yet. Top-ups and the fees the station pays show here.</p>
        ) : (
          <ul>
            {history.map((h) => {
              const who = h.to ? (labels[h.to.toLowerCase()] ?? (h.account?.kind === "main" ? "Main account" : h.account?.label) ?? short(h.to)) : undefined;
              const t = historyText(h, who);
              return (
                <li key={`${h.hash}:${h.at}`} data-kind={h.kind}>
                  <span className={`gasHistIco${t.gain ? " gain" : ""}`} aria-hidden>
                    {t.gain ? <Plus size={15} /> : <Fuel size={15} />}
                  </span>
                  <span>
                    <b>{t.title}</b>
                    <small>
                      {new Date(h.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                      {t.detail && h.kind !== "topup" ? ` · ${t.detail}` : ""}
                      <TxLink hash={h.hash} before=" · " />
                    </small>
                  </span>
                  <em className={t.gain ? "gain" : ""}>{mask(hidden, t.amount)}</em>
                </li>
              );
            })}
          </ul>
        )}
      </details>
    </section>
  );
}

/**
 * Home: one row in the balance card with both things that pay network fees, the BNB at the main address and the gas
 * account's credit, and a button that explains them and opens the top-up. On a phone the row keeps only the numbers
 * ("Gas · 0.01 BNB · $0.00 credit"); the words in <small> show on wider screens.
 */
export function GasRow({ refresh = 0, changed, ready = true }: { refresh?: number; changed?: () => void; ready?: boolean }) {
  const { hidden } = useHideBalances();
  const { account, info, available, error, updating, awaitingCredit } = useGasAccount(refresh, ready);
  const { amount: bnb, error: bnbError } = useMainGas(refresh, ready);
  const [open, setOpen] = useState(false);
  if (!available && bnb === undefined) return null;
  // Not read yet (or the station can't be reached right now): no credit shown, just the way to top up. Never a
  // made-up "$0.00": while a read after a top-up runs, the last value shows with "Updating…".
  const credit = account ? mask(hidden, usd(account.balanceUsd)) : error ? null : "…";
  return (
    <div className="gasRow">
      <GasGauge credit={account ? account.balanceUsd : null} available={available} size={0.3} />
      <span>
        Gas
        {bnb !== undefined && (
          <>
            {" · "}
            {mask(hidden, bnbText(bnb))}
            <small> at your address</small>
          </>
        )}
        {available && account && (
          <>
            {" · "}
            {credit}
            <small> gas account</small> credit
            {(updating || awaitingCredit) && <Updating />}
          </>
        )}
        {/* Neither read yet. */}
        {bnb === undefined && !account && !error && " · …"}
      </span>
      <button type="button" className="key sm" onClick={() => setOpen(true)}>
        {available ? "Top up" : "Details"}
      </button>
      {open && (
        <Dialog title="Gas for network fees" close={() => setOpen(false)} className="gasSheet">
          <div className="gasPanel">
            <GasGauge credit={account ? account.balanceUsd : null} available={available} size={0.66} />
            <GasSources bnb={bnb} bnbError={bnbError} credit={credit ?? "…"} available={available} />
          </div>
          {available && <TopUpForm info={info} perTx={perTransactionUsd(account?.history ?? [], info)} done={() => changed?.()} />}
        </Dialog>
      )}
    </div>
  );
}
