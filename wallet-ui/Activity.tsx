"use client";
// Activity: what this wallet did, newest first, from the wallet core. Amounts are yours to see (they're
// encrypted on-chain); they're masked here too while balances are hidden.
//
// Live, the list comes from the SNAP! backend's activity index (the main account's: direct in Balanced, through the
// Nym mixnet in Maximum, where the first answer can take a while). Until the index has answered once, this says it is
// loading (or that it can't reach the index yet and keeps trying): "Nothing yet" only ever means the index answered
// with nothing. A row whose counterparty is one of the user's accounts carries a "via Nym" marker (ViaNym): what names
// an account is read and sent through Nym.
import { useEffect, useRef, useState } from "react";
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, FileText, Fuel, Gift, Lock, Shuffle, TrendingUp, Unlock, Vote } from "lucide-react";
import { formatAmount, type ActivityItem } from "@snap/utils/mock";

import LoadingNote from "./LoadingNote";
import { isGasStation, loadGasInfo } from "./gas";
import { useNetworkMode } from "./nym/hooks";
import { mask, maskAmounts, useHideBalances } from "./privacy";
import { coreMode, fetchVia, getSnap, isOwnAccount, RPC_URL } from "./snap";
import { pollEvery, startPoll } from "./apps/pacing";
import TxLink from "./TxLink";
import ViaNym from "./ViaNym";

const icons: Record<ActivityItem["kind"], typeof ArrowUpRight> = {
  send: ArrowUpRight,
  receive: ArrowDownLeft,
  shield: Lock,
  unshield: Unlock,
  swap: ArrowLeftRight,
  relay: Shuffle,
  perp: TrendingUp,
  prediction: Vote,
  request: FileText,
  gas: Fuel,
};

function when(at: number) {
  const s = Math.round((Date.now() - at) / 1000);
  if (s < 60) return "Just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

const ZERO = /^0x0{40}$/i;

/**
 * Whether a row is money coming in. The core uses one kind for both directions of a request ("Paid a request in X" out,
 * "Payment received for a request, in X" in), and of a relay or swap leg; it marks the direction when it can
 * (`outgoing`), else the words say it.
 */
function incoming(a: ActivityItem): boolean {
  if (a.outgoing !== undefined) return !a.outgoing;
  return /^Payment received/.test(a.description);
}

// ---- Test tokens ---------------------------------------------------------------------------------------------------
// The index lists any credit minted into the private balance as "shield", whoever made it. The test-token faucet wraps
// tokens straight into the wallet's private balance from its own address, so a "shield" whose transaction this wallet
// didn't send is test tokens received. Who sent a transaction is public; it is asked once per hash, on the main route
// (a shield into the main account: direct in Balanced, through the mixnet in Maximum), and kept in memory only.

const senders = new Map<string, Promise<string | null>>();
function senderOf(hash: string): Promise<string | null> {
  let p = senders.get(hash);
  if (!p) {
    p = fetchVia("main")(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionByHash", params: [hash] }),
    })
      .then((r) => r.json() as Promise<{ result?: { from?: string } | null }>)
      .then((j) => j.result?.from ?? null);
    // A failed lookup is asked again next time.
    p.catch(() => senders.delete(hash));
    senders.set(hash, p);
  }
  return p;
}

/** The hashes of shields this wallet didn't send itself (live only): test tokens from the faucet. */
async function receivedShields(items: ActivityItem[], main: string): Promise<Set<string>> {
  const out = new Set<string>();
  const hashes = [...new Set(items.filter((a) => a.kind === "shield" && a.hash).map((a) => a.hash!))];
  await Promise.all(
    hashes.map(async (h) => {
      const from = await senderOf(h).catch(() => null);
      if (from && from.toLowerCase() !== main.toLowerCase()) out.add(h);
    }),
  );
  return out;
}

/**
 * Live, each read is the index plus a decryption of the amounts: every 30 s (60 s in the extension), only while the
 * page is visible, never two at once. Demo reads are local and cheap.
 */
const POLL_MS = 30_000;
const DEMO_POLL_MS = 5_000;

export default function ActivityList({ refresh = 0 }: { refresh?: number }) {
  const [items, setItems] = useState<ActivityItem[] | null>(null);
  // Failed reads since the last answer: until the first answer, the screen keeps loading and says it is retrying.
  const [failures, setFailures] = useState(0);
  const [gifts, setGifts] = useState<ReadonlySet<string>>(new Set());
  const { hidden } = useHideBalances();
  const mode = useNetworkMode();
  const busy = useRef(false);
  useEffect(() => {
    let live = true;
    const load = async () => {
      // One read at a time: through the mixnet one can take longer than the poll.
      if (busy.current) return;
      busy.current = true;
      try {
        const s = await getSnap();
        // The gas station's address (public), so a gas-account top-up reads as one, not as a send to a stranger.
        const [list] = await Promise.all([s.activity.list({ limit: 50 }), loadGasInfo()]);
        if (!live) return;
        setItems(list);
        setFailures(0);
        if (coreMode() === "live" && list.some((a) => a.kind === "shield")) {
          const got = await receivedShields(list, s.keys.address());
          if (live) setGifts((old) => (got.size === old.size && [...got].every((h) => old.has(h)) ? old : got));
        }
      } catch {
        // Keep what was shown (or the loading state): a failed read is not "nothing".
        if (live) setFailures((n) => n + 1);
      } finally {
        busy.current = false;
      }
    };
    const stop = startPoll(load, coreMode() === "live" ? pollEvery(POLL_MS) : DEMO_POLL_MS);
    return () => {
      live = false;
      stop();
    };
  }, [refresh]);

  if (!items)
    return failures > 0 ? (
      <LoadingNote
        step="custom"
        title="Can't reach your activity yet. Trying again…"
        hint={`The activity list comes from the SNAP! server${coreMode() === "live" && mode === "maximum" ? " through the Nym mixnet" : ""}. Nothing is lost: it shows here once the server answers.`}
        live={coreMode() === "live"}
      />
    ) : (
      <LoadingNote step="activity" live={coreMode() === "live"} />
    );
  if (!items.length) return <p className="actEmpty">Nothing yet. Sends, swaps and trades show up here.</p>;
  const months: { label: string; items: ActivityItem[] }[] = [];
  for (const a of items) {
    const label = new Date(a.at).toLocaleDateString("en-US", { month: "long", year: new Date(a.at).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
    const group = months.at(-1);
    if (group?.label === label) group.items.push(a);
    else months.push({ label, items: [a] });
  }
  return (
    <div className="actMonths">
      {months.map((m) => (
        <section key={m.label}>
          <h3 className="actMonth">{m.label}</h3>
          <ul className="actList">
            {m.items.map((a) => {
              const gift = a.kind === "shield" && !!a.hash && gifts.has(a.hash);
              // A confidential transfer to the gas station is a gas-account top-up: kind "gas" from the index, or a
              // "send" to the station's address from a server that doesn't mark it yet.
              const topUp = a.kind === "gas" || (a.kind === "send" && isGasStation(a.counterparty));
              const Icon = gift ? Gift : topUp ? Fuel : (icons[a.kind] ?? ArrowLeftRight);
              // Money in shows "+", money out "−"; moves within the wallet (swaps, relay, shield) show no sign. A
              // request is either: a payment to your request comes in.
              const sign =
                a.kind === "receive" || gift || (a.kind === "request" && incoming(a))
                  ? "in"
                  : a.kind === "send" || a.kind === "request" || topUp
                    ? "out"
                    : "move";
              // A shield is minted from no one: the zero address means nothing to the reader; the gas station neither.
              const counterparty = a.counterparty && !ZERO.test(a.counterparty) && !topUp ? a.counterparty : undefined;
              return (
                <li key={a.id} className="actRow">
                  <span className={`actIcon ${gift ? "receive" : topUp ? "gas" : a.kind}`} aria-hidden>
                    <Icon size={18} />
                  </span>
                  <span className="actText">
                    <strong>{gift ? "Test tokens received" : topUp ? "Gas account top-up" : maskAmounts(hidden, a.description)}</strong>
                    <small>
                      {when(a.at)}
                      {gift ? " · into your private balance" : counterparty && ` · ${counterparty.slice(0, 6)}…${counterparty.slice(-4)}`}
                      {counterparty && isOwnAccount(counterparty) && <ViaNym before=" · " />}
                      <TxLink hash={a.hash} before=" · " />
                    </small>
                  </span>
                  {a.amount !== null && a.asset && (
                    <span className={`actAmount ${sign}`}>
                      {sign === "in" ? "+" : sign === "out" ? "−" : ""}
                      {mask(hidden, formatAmount(a.amount))} {a.asset}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
