"use client";
import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  BookOpen,
  BriefcaseBusiness,
  CirclePause,
  ScanSearch,
  ShieldCheck,
  TrendingUp,
  Wallet,
} from "lucide-react";
import type { Account } from "../data";
import { coreMode, getSnap, sourceOf } from "../snap";
import { isCancel } from "../ConfirmSheet";
import { openAccounts } from "../accountsNav";
import { useHideBalances } from "../privacy";
import Connect from "./Connect";
import Focus, { type FocusControls } from "./Focus";
import { market, order, price, summary, validAmount, type Price, type Request } from "./market";
import Sandbox from "./Sandbox";

type Proposal = { id: string; amount: string; status: string; signal: AbortSignal; until: number };
type MemoryRequest = { text: string; until: number; signal: AbortSignal; reply: (text?: string) => void };
type Ask = { amount: string; until: number; signal: AbortSignal; reply: (ok?: boolean) => void };
const waiting = "Waiting for wallet review";
const key = "agent.office.v1";
type Memory = { name: string; amount: string; note: string };
type Store = {
  owner: () => string | undefined;
  get: (kind: "panel", key: string) => Promise<{ value: Memory } | undefined>;
  set: (kind: "panel", key: string, value: Memory, owner: string) => Promise<void>;
};
const clock = (time: number) => new Date(time).toLocaleTimeString();
const roles = [
  [
    "Chief of Staff",
    BriefcaseBusiness,
    "Routes wallet requests and keeps your local notes. Only the connected agent interprets natural language.",
  ],
  [
    "Researcher",
    ScanSearch,
    "Reads public pool prices without sending an account address. Watches run while the wallet is open.",
  ],
  ["Trader", TrendingUp, "Prepares a fixed USDC to BNB order. Only you can approve it in SNAP."],
  ["Accountant", BookOpen, "Checks available USDC locally. Only a yes or no leaves the wallet when you allow it."],
  [
    "Auditor",
    ShieldCheck,
    "Checks proposal expiry, size and price impact. The simulator separately tracks spending and losses.",
  ],
] as const;

export default function Office({
  accounts,
  changed,
  onPending,
  ...controls
}: FocusControls & {
  accounts: Account[];
  changed: () => void;
  onPending: (value: boolean) => void;
}) {
  const { hidden } = useHideBalances();
  const wallets = accounts.flatMap((a) => {
    const s = sourceOf(a);
    return s?.kind === "sub-wallet" && s.subWallet !== undefined
      ? [{ index: s.subWallet, name: a.name, address: s.address }]
      : [];
  });
  const [selected, select] = useState("");
  const wallet = wallets.find((w) => w.address === selected);
  const [memory, setMemory] = useState<Memory>({ name: "Mochi", amount: "10", note: "" });
  const [saved, setSaved] = useState("");
  const [role, setRole] = useState(0);
  const [now, tick] = useState(Date.now);
  const [quote, setQuote] = useState<Price>();
  const [watch, setWatch] = useState("");
  const [busy, setBusy] = useState("");
  const [events, setEvents] = useState<string[]>([]);
  const [hashes, setHashes] = useState<string[]>([]);
  const [share, setShare] = useState<MemoryRequest>();
  const [ask, setAsk] = useState<Ask>();
  const [proposal, setProposal] = useState<Proposal>();
  useEffect(() => {
    onPending(!!(ask || proposal || share));
    return () => onPending(false);
  }, [ask, proposal, share, onPending]);
  const jobs = useRef(new Map<string, Proposal>());
  const lifetime = useRef(new AbortController());
  const working = useRef(false);
  const store = useRef<{ cache: Store; owner: string } | undefined>(undefined);
  const dirty = useRef(false);
  const log = (message: string) => setEvents((all) => [clock(Date.now()) + " · " + message, ...all].slice(0, 40));
  const edit = (change: Partial<Memory>) => {
    dirty.current = true;
    setSaved("");
    setMemory((m) => ({ ...m, ...change }));
  };
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const timer = setInterval(() => tick(Date.now()), 1000);
    void getSnap()
      .then(async (snap) => {
        const cache = (snap as unknown as { cache?: Store }).cache;
        const owner = cache?.owner();
        if (!cache || !owner || controller.signal.aborted) return;
        store.current = { cache, owner };
        const prior = await cache.get("panel", key);
        if (!dirty.current && prior?.value && !controller.signal.aborted) setMemory(prior.value);
      })
      .catch(() => setSaved("Memory unavailable."));
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, []);
  async function save() {
    const state = store.current;
    if (!state) return setSaved("This session only. Sealed storage is unavailable in demo mode or while locked.");
    try {
      const { cache, owner } = state;
      await cache.set("panel", key, memory, owner);
      const check = await cache.get("panel", key);
      if (cache.owner() !== owner || JSON.stringify(check?.value) !== JSON.stringify(memory)) throw Error();
      setSaved("Saved in this wallet’s encrypted local cache.");
    } catch {
      setSaved("Could not save local memory.");
    }
  }
  async function run(label: string, fn: (signal: AbortSignal) => Promise<void>, remote?: AbortSignal) {
    if (working.current) throw Error("Office busy");
    const signal = AbortSignal.any([lifetime.current.signal, ...(remote ? [remote] : [])]);
    signal.throwIfAborted();
    working.current = true;
    setBusy(label);
    try {
      await fn(signal);
    } finally {
      working.current = false;
      setBusy("");
    }
  }
  async function research(amount: string, remote?: AbortSignal) {
    let result = "";
    await run(
      "Reading pool",
      async (signal) => {
        const q = await price(amount, signal);
        setQuote(q);
        result = summary(q);
        log("Researcher · " + amount + " USDC quoted. No account shared.");
      },
      remote,
    );
    return result;
  }
  const refresh = (amount: string) =>
    void research(amount).catch(() => log("Quote unavailable. Check the network or try a smaller amount."));
  useEffect(() => {
    if (!watch) return;
    const timer = setInterval(() => {
      if (!working.current && !document.hidden) refresh(watch);
    }, 60000);
    return () => clearInterval(timer);
    // Capture the explicitly chosen amount for this watch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watch]);
  useEffect(() => {
    if (share && now >= share.until) {
      share.reply();
      setShare(undefined);
    }
    if (ask && now >= ask.until) {
      ask.reply();
      setAsk(undefined);
    }
    if (proposal && proposal.status === waiting && now >= proposal.until) {
      proposal.status = "Expired";
      setProposal(undefined);
      log("Proposal expired. Nothing signed.");
    }
  }, [ask, proposal, share, now]);

  async function handle(req: Request, signal: AbortSignal) {
    const amount = req.amount!;
    const id = req.jobId!;
    if (req.name === "pause_routine") {
      setWatch("");
      log("Agent paused price monitoring.");
      return "Paused";
    }
    if (req.name === "get_job_status") return jobs.current.get(id)?.status ?? "Unknown job";
    if (req.name === "quote_swap") return research(amount, signal);
    if (req.name === "read_memory") {
      const result = await new Promise<string | undefined>((reply) => {
        signal.addEventListener("abort", () => reply(undefined), { once: true });
        setShare({
          text: JSON.stringify({ name: memory.name, instructions: memory.note }),
          signal,
          reply,
          until: Date.now() + 75000,
        });
      });
      if (!result) throw Error();
      return result;
    }
    if (req.name === "prepare_swap") {
      const existing = jobs.current.get(id);
      if (existing) return existing.amount === amount ? existing.status : "Job ID already used";
      if (proposal || working.current || jobs.current.size >= 100) return "Busy or session limit reached";
      const next = { id, amount, signal, status: waiting, until: Date.now() + 120000 };
      jobs.current.set(id, next);
      setProposal(next);
      log("Trader · Review requested for " + amount + " USDC.");
      return waiting;
    }
    if (req.name !== "check_funds" || working.current || ask) throw Error();
    const granted = await new Promise<boolean | undefined>((reply) => {
      signal.addEventListener("abort", () => reply(undefined), { once: true });
      setAsk({ amount, reply, signal, until: Date.now() + 75000 });
    });
    if (granted === undefined) throw Error();
    return (
      (coreMode() === "demo" ? "Demo - " : "Testnet - ") +
      "Sufficient USDC before network fees: " +
      (granted ? "yes" : "no")
    );
  }
  async function answer(request: Ask) {
    if (!wallet) return;
    await run(
      "Checking funds",
      async (signal) => {
        const available = await (await market()).maxIn(wallet.index, "USDC");
        signal.throwIfAborted();
        if (Date.now() >= request.until) throw Error();
        const enough = available >= order(request.amount).amountIn;
        request.reply(enough);
        log("Accountant · Shared a one-time answer only.");
      },
      request.signal,
    ).catch(() => request.reply());
    setAsk(undefined);
  }
  function disconnect() {
    jobs.current.clear();
    setShare(undefined);
    setProposal(undefined);
    setAsk(undefined);
    log("Local session ended.");
  }
  async function review(amount: string, job?: Proposal) {
    if (!wallet || working.current || (job && (job.status !== waiting || job.until <= Date.now()))) return;
    if (job) {
      job.status = "Review in progress";
      setProposal(undefined);
    }
    setHashes([]);
    await run(
      "Reviewing trade",
      async (signal) => {
        const pool = await market();
        signal.throwIfAborted();
        const params = order(amount);
        const q = await pool.poolQuote(params, signal);
        signal.throwIfAborted();
        if (q.impactBps >= 300 || q.minOut <= 0n) throw Error("Price impact too high");
        if (job && Date.now() >= job.until) throw Error("Proposal expired");
        const result = await pool.swap(
          wallet.index,
          { ...params, deadlineMin: 5, approveUnlimited: false, maxImpactBps: 300, walletLabel: wallet.name },
          { signal },
        );
        if (job) job.status = "Completed";
        log(result.detail ?? "Swap completed.");
        setHashes(result.hashes ?? []);
        setQuote(undefined);
        changed();
      },
      job?.signal,
    ).catch((e) => {
      const status = isCancel(e) ? "Declined" : "Could not confirm completion. Check Activity before retrying.";
      if (job) job.status = status;
      log(status);
    });
  }
  const fresh = quote && now < quote.at + 30000;
  const status = [
    ask || proposal || share ? "Needs you" : "Ready",
    busy === "Reading pool" ? "Quoting" : watch ? "Watching" : "Available",
    proposal ? "Review" : busy === "Reviewing trade" ? "Working" : "Standby",
    ask ? "Permission" : "Standby",
    quote && quote.impact >= 3 ? "High impact" : "Rules active",
  ];
  return (
    <>
      <Focus
        {...controls}
        pending={!!(ask || proposal || share)}
        busy={busy}
        watch={watch}
        quote={quote}
        last={hidden ? "" : events[0]}
        research={research}
        setWatch={setWatch}
      />
      <div hidden={controls.focus}>
        <div className="dkPage ao">
          <header>
            <div>
              <small>AGENT MODE · {coreMode() === "demo" ? "DEMO" : "BNB TESTNET"}</small>
              <h1>My office</h1>
            </div>
            <Connect handle={handle} reset={disconnect} />
          </header>
          <div className="aoFloor">
            <div className="aoHeading">
              <h2>{memory.name || "My agent"}’s team</h2>
              <span>Wallet tools · Human approval</span>
            </div>
            <div className="aoTeam">
              {roles.map(([name, Icon], i) => (
                <button key={name} aria-pressed={role === i} onClick={() => setRole(i)}>
                  <span className="aoAvatar">
                    <Icon size={25} />
                  </span>
                  <strong>{name}</strong>
                  <small>{status[i]}</small>
                </button>
              ))}
            </div>
            <p>{roles[role][2]}</p>
          </div>
          <section className="dkCard aoDesk">
            <div className="aoHeading">
              <h2>Decision desk</h2>
              <span>
                <ShieldCheck size={16} /> No auto-signing
              </span>
            </div>
            <label>
              <Wallet size={17} />
              Execution account
              <select
                aria-label="Execution account"
                disabled={!!busy}
                value={wallet?.address ?? ""}
                onChange={(e) => select(e.target.value)}
              >
                <option value="">Select a sub-wallet</option>
                {wallets.map((w) => (
                  <option key={w.address} value={w.address}>
                    {w.name} · …{w.address.slice(-5)}
                  </option>
                ))}
              </select>
            </label>
            <div className="aoActions">
              <button onClick={() => openAccounts({ create: { name: memory.name + " · " + (wallets.length + 1) } })}>
                New account
              </button>
              {wallet && (
                <>
                  <button
                    onClick={() =>
                      openAccounts({ account: wallet.index, fund: [{ asset: "USDC", amount: memory.amount }] })
                    }
                  >
                    Add funds
                  </button>
                  <button onClick={() => openAccounts({ account: wallet.index, moveBack: true })}>Return funds</button>
                </>
              )}
            </div>
            {ask && (
              <div className="aoAlert">
                Share whether this account has {ask.amount} USDC before fees? Your agent receives only yes or no.
                <div className="aoActions">
                  <button disabled={!wallet || !!busy} onClick={() => void answer(ask)}>
                    Share once
                  </button>
                  <button
                    disabled={!!busy}
                    onClick={() => {
                      ask.reply();
                      setAsk(undefined);
                    }}
                  >
                    Decline
                  </button>
                </div>
              </div>
            )}
            {proposal && (
              <div className="aoAlert">
                Your agent proposes swapping {proposal.amount} USDC for BNB on PancakeSwap. SNAP will fetch a fresh
                quote for confirmation.
                <div className="aoActions">
                  <button disabled={!wallet || !!busy} onClick={() => void review(proposal.amount, proposal)}>
                    Review proposal
                  </button>
                  <button
                    onClick={() => {
                      proposal.status = "Declined";
                      setProposal(undefined);
                      log("Proposal declined.");
                    }}
                  >
                    Decline
                  </button>
                </div>
              </div>
            )}
            {share && (
              <div className="aoAlert">
                Share these notes once with your connected client and its AI provider?
                <pre>{hidden ? "Unhide balances to review the notes." : share.text}</pre>
                <div className="aoActions">
                  <button
                    disabled={hidden}
                    onClick={() => {
                      if (!share.signal.aborted && Date.now() < share.until) {
                        share.reply(share.text);
                        log("Shared employee notes once.");
                      } else share.reply();
                      setShare(undefined);
                    }}
                  >
                    Share notes once
                  </button>
                  <button
                    onClick={() => {
                      share.reply();
                      setShare(undefined);
                    }}
                  >
                    Decline notes
                  </button>
                </div>
              </div>
            )}
            {!share && !ask && !proposal && <p>No pending requests. Connect an agent to receive proposals here.</p>}
          </section>
          <div className="aoColumns">
            <section className="dkCard">
              <h2>Research desk</h2>
              <p>
                PancakeSwap · USDC <ArrowRight size={14} /> BNB
              </p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (validAmount(memory.amount)) refresh(memory.amount);
                }}
              >
                <input
                  aria-label="Quote amount in USDC"
                  inputMode="decimal"
                  value={memory.amount}
                  maxLength={10}
                  onChange={(e) => edit({ amount: e.target.value })}
                />
                <button className="aoPrimary" disabled={!!busy || !validAmount(memory.amount)}>
                  Get quote
                </button>
              </form>
              {!validAmount(memory.amount) && <p>Enter more than 0 and up to 20 USDC, with at most six decimals.</p>}
              {quote && (
                <div className="aoQuote">
                  <strong>
                    {quote.amount} USDC → ≈{Number(quote.output).toPrecision(6)} BNB
                  </strong>
                  <p>Minimum {quote.minimum} BNB · 0.5% slippage</p>
                  <p>
                    {quote.route} · {quote.impact}% impact · {quote.fee}% pool fee per hop included. Gas excluded.
                  </p>
                  <p>
                    {clock(quote.at)} · {fresh ? "Refreshes on review" : "Expired · Get a new quote"}
                  </p>
                  <button
                    disabled={!fresh || !wallet || !!busy || quote.impact >= 3}
                    onClick={() => void review(quote.amount)}
                  >
                    Review {quote.amount} USDC swap
                  </button>
                </div>
              )}
              <button
                disabled={!watch && !validAmount(memory.amount)}
                onClick={() => {
                  setWatch(watch ? "" : memory.amount);
                  if (!watch) refresh(memory.amount);
                }}
              >
                {watch ? (
                  <>
                    <CirclePause size={16} />
                    Pause {watch} USDC watch
                  </>
                ) : (
                  "Watch every minute"
                )}
              </button>
              <p>Runs while this tab is visible and unlocked. Quotes only.</p>
            </section>
            <section className="dkCard">
              <h2>Office activity</h2>
              <p role="status">{busy || "Session log"}</p>
              {hashes.map((h) => (
                <p key={h}>
                  {coreMode() === "demo" ? (
                    "Demo receipt"
                  ) : (
                    <a href={"https://testnet.bscscan.com/tx/" + h} target="_blank" rel="noreferrer">
                      View testnet receipt
                    </a>
                  )}
                </p>
              ))}
              <div className="aoLog" aria-live="polite">
                {hidden
                  ? "Activity hidden"
                  : events.length
                    ? events.map((event, i) => <p key={i}>{event}</p>)
                    : "Your first quote or request will appear here."}
              </div>
            </section>
            <section className="dkCard">
              <h2>Employee memory</h2>
              <label>
                Name
                <input value={memory.name} maxLength={28} onChange={(e) => edit({ name: e.target.value })} />
              </label>
              <label>
                Employee instructions
                <textarea
                  rows={3}
                  maxLength={500}
                  value={memory.note}
                  onChange={(e) => edit({ note: e.target.value })}
                />
              </label>
              <p>
                Notes stay local until you approve sharing them. Never enter secrets. Save your name, notes and default
                quote amount.
              </p>
              <button disabled={!validAmount(memory.amount) || !memory.name.trim()} onClick={() => void save()}>
                Save memory
              </button>
              <p>{saved}</p>
            </section>
            <Sandbox quote={quote} name={memory.name} />
          </div>
        </div>
      </div>
    </>
  );
}
