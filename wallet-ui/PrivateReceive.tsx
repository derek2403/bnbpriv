"use client";
// Private receive, the Private tab of the Receive page: fresh one-time addresses with no on-chain link to the main
// account. Live, money paid to one is then moved into the private balance through each token's relay (the backend
// pays the gas and keeps a small fee per move: 0.3 USDC, or about $0.30 of another token). The relay transfer only
// moves forward while
// someone asks for its status, so this tab polls its open transfers every 20 s while it is shown (relayWatcher.ts
// shares the calls with the wallet-wide watcher).
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Check, Copy, Plus, QrCode, RefreshCw, ShieldCheck } from "lucide-react";
import {
  ASSETS,
  formatAmount,
  relayOf,
  type AssetSymbol,
  type Balance,
  type Progress,
  type ReceiveAddress,
  type RelayStatus,
  type RelayTicket,
  type SignIntent,
} from "@snap/utils/mock";

import Qr from "./Qr";
import SmallCrowdStep, { ON_TESTNET } from "./SmallCrowd";
import { AddressText, ShareButton, useCopy } from "./ReceivePage";
import { mask, useHideBalances } from "./privacy";
import { arrivalHandled, nextRelayCheck, onRelayArrival, pollRelay } from "./relayWatcher";
import { pollEvery, startPoll } from "./apps/pacing";
import { coreMode, getSnap } from "./snap";
import { RelayTxLinks } from "./TxLink";
import { isCancel } from "./ConfirmSheet";
import { errorText } from "./errors";
import { MainGasActions } from "./GasActions";
import { Well } from "./Surfaces";

/** The core's words when nothing can pay a main-account fee (NoMainGasError). */
const MAIN_GAS_TEXT = /^Nothing can pay the (withdrawal's )?network fee|^Not enough BNB for the network fee/;

type Status = ReceiveAddress["status"];
type Polled = readonly [RelayTicket, RelayStatus];

/** What SNAP! takes for moving a payment of USDC in (it pays the gas): 0.3 USDC, in the token's units. */
const FEE = 300_000n;
/**
 * The fee for moving `asset` in, in its units (utils live/receive.ts sweepFeeOf): 0.3 USDC, or 3/10 of the token's
 * relay fee (worth about $0.30); null when the token has no relay.
 */
function feeOf(asset: AssetSymbol): bigint | null {
  if (asset === "USDC") return FEE;
  const fee = relayOf(asset)?.fee ?? 0n;
  return fee > 0n ? (fee * 3n + 9n) / 10n : null;
}
/** The fee in words, e.g. "0.3 USDC" or "0.00069 BNB". */
const feeText = (asset: AssetSymbol) => `${formatAmount(feeOf(asset) ?? 0n, ASSETS[asset]?.decimals ?? 6, 6)} ${asset}`;
/**
 * How often the open tab asks about a moving payment (doubled in the extension): every 5 s while one is under way, so
 * it lands soon after its random wait (5 to 20 s on testnet, snap.ts relayDelayMs) ends; a wait that ends before the
 * next check is checked when it ends (nextRelayCheck). POLL_MS when none is.
 */
const POLL_MS = 20_000;
const OPEN_POLL_MS = 5_000;
/** Demo: the sample payment moves on its own, and the read is a local one. */
const DEMO_POLL_MS = 5_000;

const PILL: Record<Status, string> = { waiting: "Waiting", paid: "Paid", moving: "Moving", arrived: "Arrived" };
const STEP: Record<Progress["step"], string> = {
  encrypting: "Hiding the amount (about 20 s)…",
  signing: "Signing…",
  sending: "Sending…",
  confirming: "Waiting for confirmation…",
  decrypting: "Reading what arrived…",
  "waiting-batch": "Waiting…",
  "waiting-relay": "In the relay…",
  unwrapping: "Finishing up…",
};
/** The core's own detail for these steps uses its inner words ("voucher", "bucket"): the plain label instead. */
const PLAIN_ONLY = new Set<Progress["step"]>(["encrypting", "waiting-batch", "waiting-relay"]);
const stepText = (p: Progress) => (PLAIN_ONLY.has(p.step) ? STEP[p.step] : (p.detail ?? STEP[p.step] ?? "Working…"));

const final = (s: RelayStatus | undefined) => s?.state === "done" || s?.state === "failed";
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const message = (e: unknown) => errorText(e);
const newestFirst = (list: ReceiveAddress[]) => [...list].sort((a, b) => b.createdAt - a.createdAt || b.index - a.index);
const amountOf = (amount: bigint, asset: keyof typeof ASSETS) => formatAmount(amount, ASSETS[asset]?.decimals ?? 6);
function timeLeft(ms: number) {
  const s = Math.ceil(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.ceil(s / 60)} min`;
}

/** What a one-time address holds that can move in: a token with a relay, more than its fee. USDC first. */
function movableOf(received: readonly Balance[]): Balance[] {
  return received
    .filter((b) => {
      const fee = feeOf(b.asset);
      return fee !== null && b.amount > fee;
    })
    .sort((x, y) => Number(y.asset === "USDC") - Number(x.asset === "USDC"));
}

/** The last list read, per wallet, so the tab opens with it while a fresh one loads (live reads are slow). */
let cache: { owner: string; list: ReceiveAddress[] } | undefined;

/**
 * "Move to private balance", for the confirmation sheet. The one-time address signs an order (EIP-712) for each kind
 * of each token it holds (public, private: up to two per token) and, the first time, an EIP-7702 authorization to run
 * SnapSubAccount;
 * the SNAP! server sends them. One sheet covers all of it. The relay withdrawal that finishes the move later is a
 * transaction from the main account that the core signs without another sheet: the sheet says so (the core adds it
 * under "Then, on its own"), and it can only pay the main account, which the deposit's lock is bound to.
 */
function sweepIntent(a: ReceiveAddress, moving: Balance[]): SignIntent {
  const fees = moving.map((b) => feeText(b.asset)).join(", ") || feeText("USDC");
  return {
    title: "Move to private balance",
    rows: [
      { label: "From", value: a.label ? `${a.label} · ${a.address}` : a.address },
      { label: "Amount", value: moving.map((b) => `${amountOf(b.amount, b.asset)} ${b.asset}`).join(", ") || "What it holds" },
      { label: "SNAP! fee", value: `${fees} per move, from the funds` },
      { label: "To", value: "Your private balance, through the relay" },
    ],
    public: [
      "What was paid to the one-time address (already public)",
      "That it went into the relay, and when",
      "Later, that your main account took a hidden amount out of the same relay batch, alongside other people's deposits",
    ],
    private: ["Which deposit in the batch was yours", "That the one-time address is yours", "The amount that reaches your private balance"],
    feePayer: `The SNAP! server pays it and keeps ${fees} per move`,
    steps: [
      { label: "Set up the address", kind: "authorization", optional: true },
      { label: "Sign the move", kind: "typed-data", functionName: "Sweep", repeat: 2 * Math.max(1, moving.length) },
    ],
  };
}

type SweepEvent = { index: number; text: string; end?: { error?: string; cancelled?: boolean } };
/**
 * The sweep under way. It outlives the tab (switching tabs or leaving the page doesn't stop the core), so it is
 * kept here: a reopened tab shows it and can't start a second sweep of the same money.
 */
type SweepJob = { index: number; text: string; listener?: (e: SweepEvent) => void };
let sweeping: SweepJob | undefined;

/** One relay transfer on its way: where it is, in plain words, and the small-crowd step when it is held. */
function RelayProgress({
  ticket,
  status,
  showAmount,
  hidden,
  accept,
}: {
  ticket: RelayTicket;
  status: RelayStatus | undefined;
  showAmount: boolean;
  hidden: boolean;
  accept: (t: RelayTicket) => Promise<void>;
}) {
  const prefix = showAmount ? `${mask(hidden, amountOf(ticket.amount, ticket.asset))} ${ticket.asset}: ` : "";
  const crowd = status?.crowd && status.crowd.have < status.crowd.need ? status.crowd : undefined;
  const fill = status?.state === "waiting-bucket" && !crowd ? status.bucketFill : undefined;

  let text: string;
  switch (status?.state) {
    case undefined:
      text = "Checking the relay…";
      break;
    case "depositing":
      // Its answer was lost (RelayStatus.unsure): looked for on-chain, never an endless "Going into the relay".
      text = status.unsure === "unknown"
        ? "Not confirmed yet: it is either still at the receive address or safe in the relay. SNAP! keeps checking."
        : status.unsure === "checking"
          ? "Checking whether it went through…"
          : "Going into the relay…";
      break;
    case "waiting-bucket":
      text = crowd
        ? ON_TESTNET
          ? `In the relay: ${crowd.have} of ${crowd.need} people so far`
          : `Waiting for more people to use the relay: ${crowd.have} of ${crowd.need}`
        : fill
          ? `Waiting for the batch to fill: ${fill.have} of ${fill.need} deposits`
          : "Waiting for the batch to fill with other people’s deposits";
      break;
    case "waiting-delay": {
      const left = (status.readyAt ?? 0) - Date.now();
      text = left > 0 ? `A random wait before the last step: about ${timeLeft(left)} left` : "Finishing the move…";
      break;
    }
    case "withdrawing":
      text = "Moving it into your private balance…";
      break;
    case "unwrapping":
      text = "Finishing up…";
      break;
    case "done":
      text = "In your private balance";
      break;
    case "failed":
      text = status.detail ?? "This move didn’t go through";
      break;
  }

  return (
    <div className="prvRelay">
      <p className={status?.state === "failed" ? "prvError" : "prvStep"} aria-live="polite">
        {prefix}
        {text}
      </p>
      {fill && (
        <span className="prvBar" aria-hidden>
          <i style={{ width: `${Math.min(100, (fill.have / Math.max(1, fill.need)) * 100)}%` }} />
        </span>
      )}
      {status?.state === "withdrawing" && status.detail && <p className="prvSmall">{status.detail}</p>}
      <RelayTxLinks ticket={ticket} status={status} />
      {crowd && <SmallCrowdStep have={crowd.have} need={crowd.need} who="this payment" onContinue={() => accept(ticket)} />}
    </div>
  );
}

/** A one-time address shown in full: QR code, address, copy and share. */
function Show({ address, live }: { address: ReceiveAddress; live: boolean }) {
  const { copied, copy } = useCopy();
  return (
    <div className="prvShow">
      <div className="rcvQr">
        <Qr text={address.address} size={180} label="QR code of the one-time address" />
      </div>
      <AddressText address={address.address} />
      <div className="rcvButtons">
        <button type="button" className="key rcvButton" onClick={() => void copy(address.address)}>
          {copied ? <Check size={17} /> : <Copy size={17} />}
          {copied ? "Copied" : "Copy"}
        </button>
        <ShareButton text={address.address} title="My one-time address" />
      </div>
      <p className="prvSmall prvCenter">
        {live
          ? "Ask the payer to send USDC (or another SNAP! token) on BNB Smart Chain testnet. Not BNB: BNB or WBNB sent here can't be picked up. For BNB, the payer must pay your request link with SNAP!. Use this address for one payment."
          : "Demo only: a sample payment shows up here after about 20 seconds."}
      </p>
    </div>
  );
}

export default function PrivateReceive({ changed }: { changed: () => void }) {
  const live = coreMode() === "live";
  const { hidden } = useHideBalances();
  const [list, setList] = useState<ReceiveAddress[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [tickets, setTickets] = useState<RelayTicket[]>([]);
  const [statuses, setStatuses] = useState<Record<string, RelayStatus>>({});
  const [open, setOpen] = useState<number | null>(null);
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [sweep, setSweep] = useState<{ index: number; text: string } | null>(() =>
    sweeping ? { index: sweeping.index, text: sweeping.text } : null,
  );
  const [canSweep, setCanSweep] = useState(false);
  const [errors, setErrors] = useState<Record<number, string>>({});
  /** The address whose move was cancelled in the confirmation sheet, for a calm note. */
  const [cancelled, setCancelled] = useState<number | null>(null);

  // The latest values, for the polling loops and callbacks.
  const listRef = useRef<ReceiveAddress[] | null>(null);
  const ticketsRef = useRef<RelayTicket[]>([]);
  const statusesRef = useRef<Record<string, RelayStatus>>({});
  const changedRef = useRef(changed);
  const loadSeq = useRef(0);
  const absorbed = useRef(new Set<string>());
  const creatingRef = useRef(false);
  const openRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    changedRef.current = changed;
  });

  const showList = useCallback((next: ReceiveAddress[], owner?: string) => {
    listRef.current = next;
    setList(next);
    if (owner) cache = { owner, list: next };
    else if (cache) cache = { ...cache, list: next };
  }, []);

  /** Reads the addresses and what each received (live: a private read per address, so slow). */
  const load = useCallback(
    async (quiet = false) => {
      const seq = ++loadSeq.current;
      const started = Date.now();
      if (!quiet) {
        setLoading(true);
        setLoadError("");
      }
      try {
        const snap = await getSnap();
        const owner = snap.keys.address();
        const got = await snap.payments.receiveAddresses();
        if (seq !== loadSeq.current) return;
        const before = listRef.current ?? [];
        // Keep addresses made while this read ran: it may have started before them.
        const made = before.filter((a) => a.createdAt >= started - 1000 && !got.some((g) => g.index === a.index));
        const next = newestFirst([...made, ...got]);
        // Demo: the sample payment lands in the private balance on its own.
        if (!live && next.some((a) => a.status === "arrived" && before.some((b) => b.index === a.index && b.status !== "arrived"))) {
          changedRef.current();
        }
        showList(next, owner);
      } catch (e) {
        if (seq === loadSeq.current && !quiet) setLoadError(message(e));
      } finally {
        if (seq === loadSeq.current) setLoading(false);
      }
    },
    [live, showList],
  );

  /** The relay transfers that came from one-time addresses (a local read). */
  const loadTickets = useCallback(async () => {
    if (!live) return;
    try {
      const snap = await getSnap();
      const mine = (await snap.subWallets.transfers()).filter((t) => t.receive !== undefined);
      ticketsRef.current = mine;
      setTickets(mine);
    } catch {}
  }, [live]);

  /** Takes in new relay statuses; when an address's last transfer finishes, reads the list again. */
  const absorb = useCallback(
    (got: Polled[]) => {
      if (!got.length) return;
      const merged = { ...statusesRef.current };
      for (const [t, s] of got) merged[t.id] = s;
      statusesRef.current = merged;
      setStatuses(merged);
      const landed = new Set<number>();
      let reload = false;
      for (const [t, s] of got) {
        // Each finished transfer once: the tab's own poll and the watcher's announcement both report it.
        if (!final(s) || t.receive === undefined || absorbed.current.has(t.id)) continue;
        if (listRef.current?.find((a) => a.index === t.receive)?.status !== "moving") continue;
        if (!ticketsRef.current.filter((x) => x.receive === t.receive).every((x) => final(merged[x.id]))) continue;
        absorbed.current.add(t.id);
        landed.add(t.receive);
        if (s.state === "done" && !arrivalHandled(t.id)) reload = true;
      }
      if (!landed.size) return;
      void load(true);
      // Balances reload once: here, unless the wallet-wide watcher already did it for this transfer.
      if (reload) changedRef.current();
    },
    [load],
  );

  // First: the last list at once (if any), then a fresh read, and the relay transfers.
  useEffect(() => {
    let active = true;
    void getSnap()
      .then((snap) => {
        if (active && cache && cache.owner === snap.keys.address() && !listRef.current) showList(cache.list);
      })
      .catch(() => {})
      .finally(() => {
        if (!active) return;
        void load();
        void loadTickets();
        void getSnap().then((s) => active && setCanSweep(!!s.payments.sweepReceive), () => {});
      });
    return () => {
      active = false;
    };
  }, [load, loadTickets, showList]);

  // Live: follow open relay transfers. Each status call is also what moves the transfer forward.
  const openKey = tickets
    .filter((t) => !final(statuses[t.id]))
    .map((t) => t.id)
    .join(",");
  useEffect(() => {
    if (!live || !openKey) return;
    let stopped = false;
    async function tick() {
      // One at a time, like the watcher: a due transfer sends a transaction from the main account, and two sent at
      // once could clash; each call is also a few reads through the mixnet.
      for (const t of ticketsRef.current.filter((x) => !final(statusesRef.current[x.id]))) {
        if (stopped) break;
        const s = await pollRelay(t).catch(() => null);
        // Taken in even if this loop was replaced meanwhile, so the answer isn't asked for twice.
        if (s) absorb([[t, s]]);
      }
    }
    // One check at a time, none while the page is hidden (apps/pacing.ts), and at the end of a random wait that
    // ends before the next check.
    const anyOpen = () => ticketsRef.current.some((x) => !final(statusesRef.current[x.id]));
    const stop = startPoll(tick, () => nextRelayCheck(Object.values(statusesRef.current), pollEvery(anyOpen() ? OPEN_POLL_MS : POLL_MS)));
    return () => {
      stopped = true;
      stop();
    };
  }, [live, openKey, absorb]);

  // Live: a transfer the wallet-wide watcher saw arrive.
  useEffect(() => {
    if (!live) return;
    return onRelayArrival((t) => {
      if (t.receive !== undefined && ticketsRef.current.some((x) => x.id === t.id)) absorb([[t, { state: "done" }]]);
    });
  }, [live, absorb]);

  // Demo: sample payments arrive and move on their own; the list read is cheap, so watch it while any is under way.
  const unsettled = !live && !!list?.some((a) => a.status !== "arrived");
  useEffect(() => {
    if (!unsettled) return;
    return startPoll(() => load(true), DEMO_POLL_MS, { immediate: false });
  }, [unsettled, load]);

  /** Progress and the end of a sweep, possibly one started before this tab was last opened. */
  const onSweep = useCallback(
    (e: SweepEvent) => {
      if (!e.end) return setSweep({ index: e.index, text: e.text });
      setSweep(null);
      if (e.end.cancelled) return setCancelled(e.index);
      if (e.end.error) setErrors((x) => ({ ...x, [e.index]: e.end!.error! }));
      else showList((listRef.current ?? []).map((x) => (x.index === e.index ? { ...x, status: "moving" as const } : x)));
      // A sweep that failed part-way may still have left a transfer to follow.
      void loadTickets();
    },
    [showList, loadTickets],
  );
  useEffect(() => {
    const job = sweeping;
    if (!job) return;
    job.listener = onSweep;
    setSweep({ index: job.index, text: job.text });
    return () => {
      if (job.listener === onSweep) job.listener = undefined;
    };
  }, [onSweep]);

  useEffect(() => {
    if (open !== null) openRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [open]);

  async function create(e: FormEvent) {
    e.preventDefault();
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreating(true);
    setCreateError("");
    try {
      const snap = await getSnap();
      const a = await snap.payments.newReceiveAddress(label.trim() || undefined);
      showList(newestFirst([a, ...(listRef.current ?? []).filter((x) => x.index !== a.index)]), snap.keys.address());
      setOpen(a.index);
      setLabel("");
    } catch (err) {
      setCreateError(message(err));
    }
    creatingRef.current = false;
    setCreating(false);
  }

  async function move(a: ReceiveAddress) {
    if (sweeping) return;
    const job: SweepJob = { index: a.index, text: "Starting…", listener: onSweep };
    sweeping = job;
    setErrors((e) => ({ ...e, [a.index]: "" }));
    setCancelled(null);
    setSweep({ index: a.index, text: job.text });
    let error: string | undefined;
    let cancel = false;
    try {
      const snap = await getSnap();
      if (!snap.payments.sweepReceive) throw new Error("Moving into the private balance works in live mode only");
      const moving = movableOf(a.received ?? []);
      await snap.payments.sweepReceive(a.index, {
        onProgress: (p) => {
          job.text = stepText(p);
          job.listener?.({ index: a.index, text: job.text });
        },
        intent: sweepIntent(a, moving),
      });
    } catch (err) {
      // Cancelled in the confirmation sheet: nothing was signed, and the button is ready again.
      if (isCancel(err)) cancel = true;
      else error = message(err);
    }
    sweeping = undefined;
    // To whichever tab shows it now (this one, or the same tab reopened).
    job.listener?.({ index: a.index, text: "", end: { error, cancelled: cancel } });
  }

  async function accept(t: RelayTicket) {
    const index = t.receive ?? -1;
    setErrors((e) => ({ ...e, [index]: "" }));
    try {
      const snap = await getSnap();
      if (!snap.subWallets.acceptSmallCrowd) throw new Error("This wallet can’t do that");
      await snap.subWallets.acceptSmallCrowd(t);
      // A check already under way answers with the old status: ask once more if it still says held.
      let s = await pollRelay(t);
      if (s.crowd && s.crowd.have < s.crowd.need) s = await pollRelay(t);
      absorb([[t, s]]);
    } catch (err) {
      setErrors((e) => ({ ...e, [index]: message(err) }));
    }
  }

  function statusOf(a: ReceiveAddress, mine: RelayTicket[]): Status {
    const known = mine.map((t) => statuses[t.id]);
    if (known.some((s) => s && !final(s))) return "moving";
    if (a.status === "moving" && known.length && known.every(final) && known.some((s) => s?.state === "done")) return "arrived";
    return a.status;
  }

  function row(a: ReceiveAddress) {
    const mine = tickets.filter((t) => t.receive === a.index).sort((x, y) => y.createdAt - x.createdAt);
    const status = statusOf(a, mine);
    const isOpen = open === a.index;
    const received = (a.received ?? []).filter((b) => b.amount > 0n);
    // What can move in (a relay, and more than its fee), and what stays: no relay, or too little for the fee.
    const movable = movableOf(received);
    const staying = received.filter((b) => !movable.includes(b));
    const noRelay = staying.filter((b) => feeOf(b.asset) === null).map((b) => b.asset);
    const tooLittle = staying.filter((b) => feeOf(b.asset) !== null).map((b) => b.asset);
    const movedIn = new Map<string, bigint>();
    for (const t of mine) if (statuses[t.id]?.state === "done") movedIn.set(t.asset, (movedIn.get(t.asset) ?? 0n) + t.amount);
    const amounts =
      status === "arrived" && movedIn.size > 0
        ? `${[...movedIn].map(([asset, amount]) => `${mask(hidden, amountOf(amount, asset))} ${asset}`).join(", ")} moved in`
        : received.length
          ? received.map((b) => `${mask(hidden, amountOf(b.amount, b.asset))} ${b.asset}`).join(", ")
          : status === "waiting"
            ? "Nothing yet"
            : "";
    const moving = mine.filter((t) => statuses[t.id] === undefined || !final(statuses[t.id]));
    const lastFailed = status === "paid" && mine[0] && statuses[mine[0].id]?.state === "failed" ? statuses[mine[0].id] : undefined;
    const sweeping = sweep?.index === a.index;

    return (
      <li key={a.index} className="prvItem" ref={isOpen ? openRef : undefined}>
        <button type="button" className="prvRow" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : a.index)}>
          <span className="prvIcon" aria-hidden>
            <QrCode size={18} />
          </span>
          <span className="prvText">
            <strong>{a.label || `One-time address ${a.index + 1}`}</strong>
            <small>
              {short(a.address)}
              {amounts && ` · ${amounts}`}
            </small>
          </span>
          <span className={`chip prvPill ${status}`}>{PILL[status]}</span>
        </button>

        {isOpen && <Show address={a} live={live} />}

        {status === "paid" && live && canSweep && (
          <div className="prvMore">
            {movable.length > 0 ? (
              <>
                <button type="button" className="key primary wide prvMove" disabled={!!sweep} onClick={() => void move(a)} aria-live="polite">
                  {sweeping ? sweep?.text : "Move to private balance"}
                </button>
                <p className="prvSmall">
                  SNAP! takes {movable.map((b) => feeText(b.asset)).join(" and ")} per move for the gas it pays into the relay; your main
                  account pays the small fee to take it out.
                  {noRelay.length > 0 && ` ${noRelay.join(" and ")} has no relay, so it stays here.`}
                  {tooLittle.length > 0 && ` ${tooLittle.join(" and ")} is less than its fee, so it stays here.`}
                </p>
              </>
            ) : (
              <p className="prvSmall">
                {tooLittle.length > 0
                  ? `Less than the fee for moving it (${tooLittle.map((x) => feeText(x)).join(", ")}), so it can’t be moved.`
                  : `${noRelay.join(" and ") || "This"} can’t be moved: it has no relay.`}
              </p>
            )}
          </div>
        )}
        {status === "paid" && !live && (
          <div className="prvMore">
            <p className="prvSmall">In the demo it moves into your private balance on its own.</p>
          </div>
        )}
        {status === "moving" && (
          <div className="prvMore">
            {moving.length > 0 ? (
              moving.map((t) => (
                <RelayProgress key={t.id} ticket={t} status={statuses[t.id]} showAmount={moving.length > 1} hidden={hidden} accept={accept} />
              ))
            ) : (
              <p className="prvStep">On its way through the relay…</p>
            )}
            {live && (
              <p className="prvSmall">
                The relay waits for a full batch and a random delay, so the timing doesn’t point to you. If you close the wallet, it
                carries on when you’re back.
              </p>
            )}
          </div>
        )}
        {lastFailed && (
          <div className="prvMore">
            <p className="prvError">The last move didn’t go through: {lastFailed.detail ?? "unknown error"}</p>
          </div>
        )}
        {cancelled === a.index && status === "paid" && (
          <div className="prvMore">
            <p className="prvSmall" role="status">
              Cancelled. Nothing was sent.
            </p>
          </div>
        )}
        {errors[a.index] && (
          <div className="prvMore">
            <div className="prvError" role="alert">
              {errors[a.index]}
              {/* The main account's fee for taking it out of the relay: the ways out. */}
              {MAIN_GAS_TEXT.test(errors[a.index]!) && <MainGasActions />}
            </div>
          </div>
        )}
      </li>
    );
  }

  return (
    <div className="rcvPanel prv">
      <div className="prvIntro">
        <span className="ico mint" aria-hidden>
          <ShieldCheck />
        </span>
        {live ? (
          <div>
            <p>Give a payer a one-time address instead of your main one. Nothing on the chain links it to you.</p>
            <details className="rcvHow">
              <summary>How it works</summary>
              <p>
                Once paid, <b>Move to private balance</b> brings the money to you through the relay: a shared pool where your payment
                waits in a batch with other people’s, so no one can tell which one was yours.{" "}
                {ON_TESTNET
                  ? "It takes about 4 minutes on testnet: SNAP! fills the batch with cover deposits right away, then a short random wait."
                  : "It usually takes a few minutes, longer when few people are using it."}
              </p>
              <p>
                SNAP! pays the network fee for moving it into the relay and keeps 0.3 USDC per move (about $0.30 of another token). The last
                step, taking it out of the relay into your private balance, is a transaction from your main account: its small network fee is
                paid in BNB, or by your gas account if Cover network fees automatically is on.
              </p>
              <p>
                Still public: what was paid to the one-time address, that it went into the relay, and that your main account later
                took a hidden amount out of the same batch.
              </p>
            </details>
          </div>
        ) : (
          <div>
            <p>Give a payer a one-time address instead of your main one. Nothing on the chain links it to you.</p>
            <p className="prvSmall">
              This is the demo wallet: each new address gets a sample payment after about 20 seconds, which then moves into your
              private balance on its own.
            </p>
          </div>
        )}
      </div>

      <form className="prvNew" onSubmit={(e) => void create(e)}>
        <Well className="prvInput">
          <input
            aria-label="Label for the new address (optional, only you see it)"
            placeholder="Label, only you see it (optional)"
            maxLength={40}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            disabled={creating}
            autoComplete="off"
          />
        </Well>
        <button className="key primary prvCreate" disabled={creating}>
          <Plus size={18} />
          {creating ? "Making it…" : "New one-time address"}
        </button>
      </form>
      {createError && (
        <p className="prvError" role="alert">
          {createError}
        </p>
      )}

      <div className="prvHead">
        <h2>Your one-time addresses</h2>
        <button type="button" className="key ghost sm prvRefresh" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={15} className={loading ? "prvSpin" : undefined} />
          {loading ? "Checking…" : "Refresh"}
        </button>
      </div>
      {loadError && (
        <p className="prvError" role="alert">
          Couldn’t check your addresses: {loadError}
        </p>
      )}
      {list === null ? (
        loading && (
          <div className="prvLoading" role="status">
            <RefreshCw size={16} className="prvSpin" />
            {live ? "Checking each address privately. This can take a minute." : "Loading…"}
          </div>
        )
      ) : list.length === 0 ? (
        <p className="prvSmall prvEmpty">None yet. Make one above and share it with whoever pays you.</p>
      ) : (
        <ul className="prvList">{list.map(row)}</ul>
      )}
    </div>
  );
}
