"use client";
// Private receive, the Private tab of the Receive page: fresh one-time addresses with no on-chain link to the main
// account. Live, money paid to one is then moved into the private balance through the shared relay (the backend
// pays the gas and keeps a 0.3 USDC fee; only USDC has a relay so far). The relay transfer only moves forward while
// someone asks for its status, so this tab polls its open transfers (relayWatcher.ts shares the calls with the
// wallet-wide watcher).
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Check, Copy, Plus, QrCode, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react";
import { ASSETS, formatAmount, type Progress, type ReceiveAddress, type RelayStatus, type RelayTicket, type SignIntent } from "@snap/utils/mock";

import Qr from "./Qr";
import { ShareButton, useCopy } from "./ReceivePage";
import { mask, useHideBalances } from "./privacy";
import { arrivalHandled, onRelayArrival, pollRelay } from "./relayWatcher";
import { coreMode, getSnap } from "./snap";
import { isCancel } from "./ConfirmSheet";
import { errorText } from "./errors";

type Status = ReceiveAddress["status"];
type Polled = readonly [RelayTicket, RelayStatus];

/** What SNAP! takes for moving a payment in (it pays the gas) (0.3 USDC, in the token's units). */
const FEE = 300_000n;
const POLL_MS = 8_000;
const DEMO_POLL_MS = 5_000;

const PILL: Record<Status, string> = { waiting: "Waiting", paid: "Paid", moving: "Moving", arrived: "Arrived" };
const STEP: Record<Progress["step"], string> = {
  encrypting: "Hiding the amount…",
  signing: "Signing…",
  sending: "Sending…",
  confirming: "Waiting for confirmation…",
  decrypting: "Reading what arrived…",
  "waiting-batch": "Waiting…",
  "waiting-relay": "In the relay…",
  unwrapping: "Finishing up…",
};

const final = (s: RelayStatus | undefined) => s?.state === "done" || s?.state === "failed";
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const message = (e: unknown) => errorText(e);
const newestFirst = (list: ReceiveAddress[]) => [...list].sort((a, b) => b.createdAt - a.createdAt || b.index - a.index);
const amountOf = (amount: bigint, asset: keyof typeof ASSETS) => formatAmount(amount, ASSETS[asset]?.decimals ?? 6);
function timeLeft(ms: number) {
  const s = Math.ceil(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.ceil(s / 60)} min`;
}

/** The last list read, per wallet, so the tab opens with it while a fresh one loads (live reads are slow). */
let cache: { owner: string; list: ReceiveAddress[] } | undefined;

/**
 * "Move to private balance", for the confirmation sheet. The one-time address signs an order (EIP-712) for each kind
 * of USDC it holds (public, private: up to two) and, the first time, an EIP-7702 authorization to run SnapSubAccount;
 * the SNAP! server sends them. One sheet covers all of it. The relay withdrawal that finishes the move later is a
 * transaction from the main account that the core signs without another sheet: the sheet says so (the core adds it
 * under "Then, on its own"), and it can only pay the main account, which the deposit's lock is bound to.
 */
function sweepIntent(a: ReceiveAddress, usdc: bigint): SignIntent {
  return {
    title: "Move to private balance",
    rows: [
      { label: "From", value: a.label ? `${a.label} · ${a.address}` : a.address },
      { label: "Amount", value: `${amountOf(usdc, "USDC")} USDC` },
      { label: "SNAP! fee", value: "0.3 USDC per move, from the funds" },
      { label: "To", value: "Your private balance, through the relay" },
    ],
    public: [
      "What was paid to the one-time address (already public)",
      "That it went into the relay, and when",
      "Later, that your main account took a hidden amount out of the same relay batch, alongside other people's deposits",
    ],
    private: ["Which deposit in the batch was yours", "That the one-time address is yours", "The amount that reaches your private balance"],
    feePayer: "The SNAP! server pays it and keeps 0.3 USDC per move",
    steps: [
      { label: "Set up the address", kind: "authorization", optional: true },
      { label: "Sign the move", kind: "typed-data", functionName: "Sweep", repeat: 2 },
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

/** One relay transfer on its way: where it is, in plain words, and the small-crowd opt-in when it is held. */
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
  const [asking, setAsking] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const prefix = showAmount ? `${mask(hidden, amountOf(ticket.amount, ticket.asset))} ${ticket.asset}: ` : "";
  const crowd = status?.crowd && status.crowd.have < status.crowd.need ? status.crowd : undefined;
  const fill = status?.state === "waiting-bucket" && !crowd ? status.bucketFill : undefined;

  let text: string;
  switch (status?.state) {
    case undefined:
      text = "Checking the relay…";
      break;
    case "depositing":
      text = "Going into the relay…";
      break;
    case "waiting-bucket":
      text = crowd
        ? `Waiting for more people to use the relay: ${crowd.have} of ${crowd.need}`
        : fill
          ? `Waiting for other deposits to mix with: ${fill.have} of ${fill.need}`
          : "Waiting for other deposits to mix with";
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
      {crowd && !asking && (
        <button type="button" className="prvLink" onClick={() => setAsking(true)}>
          Move it anyway…
        </button>
      )}
      {crowd && asking && (
        <div className="prvWarn" role="alert">
          <p>
            <TriangleAlert size={16} />
            Only {crowd.have} {crowd.have === 1 ? "person has" : "people have"} used this batch of the relay; SNAP! waits for {crowd.need}. With
            so few, someone watching the chain could link this payment to your main account.
          </p>
          <div>
            <button type="button" className="prvGhost" onClick={() => setAsking(false)} disabled={accepting}>
              Keep waiting
            </button>
            <button
              type="button"
              className="prvDanger"
              disabled={accepting}
              onClick={async () => {
                setAccepting(true);
                await accept(ticket);
                setAccepting(false);
                setAsking(false);
              }}
            >
              {accepting ? "Moving…" : "Move anyway"}
            </button>
          </div>
        </div>
      )}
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
      <p className="rcvAddress">{address.address}</p>
      <div className="rcvButtons">
        <button type="button" className="rcvButton" onClick={() => void copy(address.address)}>
          {copied ? <Check size={17} /> : <Copy size={17} />}
          {copied ? "Copied" : "Copy"}
        </button>
        <ShareButton text={address.address} title="My one-time address" />
      </div>
      <p className="prvSmall prvCenter">
        {live
          ? "Ask the payer to send USDC on BNB Smart Chain testnet. Use this address for one payment."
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
    let busy = false;
    async function tick() {
      if (busy || document.visibilityState !== "visible") return;
      busy = true;
      // One at a time, like the watcher: a due transfer sends a transaction from the main account, and two sent at
      // once could clash; each call is also a few reads through the mixnet.
      for (const t of ticketsRef.current.filter((x) => !final(statusesRef.current[x.id]))) {
        if (stopped) break;
        const s = await pollRelay(t).catch(() => null);
        // Taken in even if this loop was replaced meanwhile, so the answer isn't asked for twice.
        if (s) absorb([[t, s]]);
      }
      busy = false;
    }
    void tick();
    const timer = setInterval(() => void tick(), POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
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
    const timer = setInterval(() => document.visibilityState === "visible" && void load(true), DEMO_POLL_MS);
    return () => clearInterval(timer);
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
      const usdc = (a.received ?? []).find((b) => b.asset === "USDC")?.amount ?? 0n;
      await snap.payments.sweepReceive(a.index, {
        onProgress: (p) => {
          job.text = p.detail ?? STEP[p.step] ?? "Working…";
          job.listener?.({ index: a.index, text: job.text });
        },
        intent: sweepIntent(a, usdc),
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
    const usdc = received.find((b) => b.asset === "USDC")?.amount ?? 0n;
    const others = received.filter((b) => b.asset !== "USDC").map((b) => b.asset);
    const movedIn = mine.filter((t) => statuses[t.id]?.state === "done").reduce((sum, t) => sum + t.amount, 0n);
    const amounts =
      status === "arrived" && movedIn > 0n
        ? `${mask(hidden, amountOf(movedIn, "USDC"))} USDC moved in`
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
          <span className="prvIcon">
            <QrCode size={18} />
          </span>
          <span className="prvText">
            <strong>{a.label || `One-time address ${a.index + 1}`}</strong>
            <small>
              {short(a.address)}
              {amounts && ` · ${amounts}`}
            </small>
          </span>
          <span className={`prvPill ${status}`}>{PILL[status]}</span>
        </button>

        {isOpen && <Show address={a} live={live} />}

        {status === "paid" && live && canSweep && (
          <div className="prvMore">
            {usdc > FEE ? (
              <>
                <button type="button" className="prvMove" disabled={!!sweep} onClick={() => void move(a)} aria-live="polite">
                  {sweeping ? sweep?.text : "Move to private balance"}
                </button>
                <p className="prvSmall">
                  SNAP! takes 0.3 USDC per move for the gas it pays.{others.length > 0 && ` ${others.join(" and ")} can’t be moved yet and stays here.`}
                </p>
              </>
            ) : (
              <p className="prvSmall">
                {usdc > 0n
                  ? "Less than the 0.3 USDC fee for moving it, so it can’t be moved."
                  : `${others.join(" and ") || "This"} can’t be moved yet: only USDC goes through the relay so far.`}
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
                The relay waits for other deposits and a random delay, so the timing doesn’t point to you. If you close the wallet, it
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
            <p className="prvError" role="alert">
              {errors[a.index]}
            </p>
          </div>
        )}
      </li>
    );
  }

  return (
    <div className="rcvPanel prv">
      <div className="prvIntro">
        <ShieldCheck size={20} />
        {live ? (
          <div>
            <p>Give a payer a one-time address instead of your main one. Nothing on the chain links it to you.</p>
            <p>
              Once paid, <b>Move to private balance</b> brings the money in through the relay, mixed with other people’s deposits.
              SNAP! takes 0.3 USDC per move for the gas it pays, and only USDC can be moved for now.
            </p>
            <p className="prvSmall">
              Public: what lands at the one-time address, that it went into the relay, and that your main account later took a hidden
              amount out of the same batch. Other people’s deposits are in that batch too, so it doesn’t show which one was yours.
            </p>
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
        <input
          className="prvInput"
          aria-label="Label for the new address (optional, only you see it)"
          placeholder="Label, only you see it (optional)"
          maxLength={40}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          disabled={creating}
          autoComplete="off"
        />
        <button className="prvCreate" disabled={creating}>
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
        <button type="button" className="prvRefresh" onClick={() => void load()} disabled={loading}>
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
