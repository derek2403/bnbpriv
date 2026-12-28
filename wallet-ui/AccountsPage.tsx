"use client";
// The Accounts page: the user's accounts (HD sub-wallets with a name, e.g. "Trading"), each a separate public address
// with no direct transfer from the main account on the chain. Here the user creates and renames them, adds funds from the
// private balance (several tokens at once, each through its own relay, under one confirmation sheet) and moves
// funds back. Apps never create or fund accounts: they pick one (AccountPicker.tsx) and send the user here when it
// lacks a token (accountsNav.ts openAccounts).
//
// Balances come from accountStore.ts (the one balance source). Transfers under way are kept in this module, so
// leaving the page and coming back shows them still moving; after a reload they are rebuilt from transfers(),
// grouped by RelayTicket.batch. While the page is open it asks the relay about them (pollRelay: every 5 s live, all
// lines at once, sooner at the end of a random wait, every 2 s in demo mode, never while hidden), and the wallet-wide
// watcher (relayWatcher.ts) keeps them moving elsewhere.
//
// Network fees: an account never needs BNB. Each of its transactions is one sponsored batch (utils/src/live/sponsor.ts)
// paid back in its own USDC or WBNB, else by the gas account, else from its own BNB; each card says which
// (snap.sponsor.plan, accountStore.ts useFeePlan), and the sheet's fee row says how much.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowDownToLine, ArrowUpFromLine, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, Fuel, Pencil, Plus, RefreshCw, Route, X } from "lucide-react";
import {
  ASSETS,
  formatAmount,
  type NetworkFee,
  type ReturnQuote,
  parseAmount,
  RELAY_ASSETS,
  relayOf,
  type AssetSymbol,
  type Balance,
  type FundQuote,
  type MultiResult,
  type Progress,
  type RelayStatus,
  type RelayTicket,
} from "@snap/utils/mock";

import { isNoFeePayer, openGasAccount, type AccountsRequest } from "./accountsNav";
import { addAccount, loadPlan, openedAccount, refreshAccount, takeRecords, useAccount, useAccountList, useFeePlan, type AccountView } from "./accountStore";
import { agoText, quickList } from "./apps/fastOpen";
import { accountColor, accountLogo, AccountMini, usedInText } from "./AccountPicker";
import { startPoll } from "./apps/pacing";
import { usd } from "./data";
import { errorText } from "./errors";
import Explain from "./Explain";
import { checkIncoming, checkOutgoing, recordSpend, worthOf } from "./limits";
import { TokenIcon } from "./Icons";
import { AccountCard as CardObject, CardFan, DeckDots, MiniCard, type AccountCardProps } from "./Objects";
import { mask, useHideBalances } from "./privacy";
import Qr from "./Qr";
import { Hops, InfoRow, Well } from "./Surfaces";
import { nextRelayCheck, noteTransfers, pollRelay } from "./relayWatcher";
import TxLink, { RelayTxLinks } from "./TxLink";
import ViaNym from "./ViaNym";
import SmallCrowdStep, { ON_TESTNET } from "./SmallCrowd";
import { AccountFeeActions, MainGasActions, mainGasHelp } from "./GasActions";
import { autoGasEnabled, gasStationOn } from "./gas";
import { cachedBalances, coreMode, getSnap } from "./snap";
import { displayName } from "./stocks";
import { fundManyIntent, itemList, relayAmount, relayEta, returnManyIntent } from "./subWalletIntents";

const NAME_MAX = 32;
/** A create taking longer than this (right after a restore, the new address is checked first) says why. */
const CREATE_SLOW_MS = 2_500;
/**
 * Testnet relay transfers take about 2.5 minutes into an account and 3.5 to 4.5 minutes back (measured from the
 * confirmed sheet; subWalletIntents.ts relayEta): past these, the page says it is slower than usual.
 */
const SLOW_MS = { "to-sub-wallet": 5 * 60_000, "to-main": 7 * 60_000 } as const;
/** Quotes the add-funds form read this recently are reused by its submit (fundMany's own limit is 60 s). */
const QUOTE_FRESH_MS = 50_000;
/** Transfers older than this are not rebuilt after a reload (they finished long ago, or failed). */
const REBUILD_WITHIN_MS = 24 * 60 * 60_000;

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const decimalsOf = (asset: AssetSymbol) => ASSETS[asset]?.decimals ?? 6;
const shown = (amount: bigint, asset: AssetSymbol) => relayAmount(amount, asset);
const live = () => coreMode() === "live";
/** "usually about 2 to 3 minutes on testnet" (back: 3 to 5; demo: "usually about 10 seconds"). */
const usually = (direction: Batch["direction"]) => `usually ${relayEta(direction)}${live() ? " on testnet" : ""}`;
/** Unknown, never $0: the read failed and nothing was read before. */
const unread = (a: AccountView) => !!a.balancesError && a.balancesAt === undefined && a.balances.length === 0;
const rejected = (e: unknown) => e instanceof Error && e.name === "UserRejectedError";
/** A site's own account (made when a website connected): listed apart, under "Site accounts". */
const isSiteAccount = (a: Pick<AccountView, "protocol">) => a.protocol === "other";
/** "Network fee: about 0.05 USDC from Trading", from the core's fee words. */
const feeLine = (f: NetworkFee) => `Network fee: ${f.text.charAt(0).toLowerCase()}${f.text.slice(1)}`;

// ------------------------------------------------------------------ transfers under way (module state)

interface Line {
  asset: AssetSymbol;
  amount: bigint;
  ticket?: RelayTicket;
  status?: RelayStatus;
  /** Before the ticket exists: the deposit's own progress. */
  progress?: string;
  /** Before the ticket exists: the transactions sent for it so far (a network-fee top-up's included), for their links. */
  sentHashes?: string[];
  /** Not sent (a later item of the call failed). */
  error?: string;
  /** Done at the relay, and the account's holdings are being read again: "Arriving…" until they have been. */
  arriving?: boolean;
}
interface Batch {
  key: string;
  index: number;
  direction: "to-sub-wallet" | "to-main";
  lines: Line[];
  startedAt: number;
  /** The deposits are still being sent (fundMany/returnMany hasn't resolved). */
  sending: boolean;
  /** Its arrival is being taken in (the balances read again), then done: changed() was called. */
  settling?: boolean;
  settled?: boolean;
  dismissed?: boolean;
}
let batches: Batch[] = [];
let batchVersion = 0;
const batchListeners = new Set<() => void>();
function setBatches(next: Batch[]) {
  batches = next;
  batchVersion++;
  // Auto-lock waits while any of these is under way (relayWatcher.ts transfersUnderWay, Onboarding.tsx useAutoLock),
  // and a network-mode switch while a deposit is still being sent.
  const open = next.filter((b) => !b.dismissed && batchOpen(b));
  noteTransfers("accounts-page", open.length, open.filter((b) => b.sending).length);
  for (const l of [...batchListeners]) l();
}
const patchBatch = (key: string, patch: (b: Batch) => Batch) => setBatches(batches.map((b) => (b.key === key ? patch(b) : b)));
const subscribeBatches = (l: () => void) => {
  batchListeners.add(l);
  return () => void batchListeners.delete(l);
};
let batchOwner = "";

const finalState = (s?: RelayStatus) => s?.state === "done" || s?.state === "failed";
const lineFinal = (l: Line) => !!l.error || (finalState(l.status) && !l.arriving);
const batchOpen = (b: Batch) => b.sending || b.lines.some((l) => !lineFinal(l));

/**
 * A deposit's progress before its ticket exists. The core may first get the main account's network fee ready (a
 * gas-account top-up, an advance, a drip): those carry their own words (p.detail), and nothing has gone to the relay yet.
 */
function progressText(p: Progress): string {
  if (p.detail) return `${p.detail.replace(/[.…]+$/, "")}…`;
  if (p.step === "encrypting") return "Hiding the amount…";
  if (p.step === "sending") return "Sending…";
  return "Getting the network fee ready…";
}

/** A line before its ticket: the progress words, and the transaction just sent (if any) added to its links. */
const withProgress = (l: Line, p: Progress): Line => ({
  ...l,
  progress: progressText(p),
  ...(p.hash && !l.sentHashes?.includes(p.hash) ? { sentHashes: [...(l.sentHashes ?? []), p.hash] } : {}),
});

/** The transactions a line's move sent besides its deposit and withdrawal (a network-fee top-up, an approval). */
const otherSent = (l: Line): string[] => {
  const known = [l.status?.hash, l.ticket?.hash, l.status?.withdrawHash, l.status?.nativeHash].filter(Boolean).map((h) => h!.toLowerCase());
  return (l.sentHashes ?? []).filter((h) => !known.includes(h.toLowerCase()));
};

function lineText(l: Line, now: number): string {
  if (l.error) return `Not sent: ${l.error}`;
  if (!l.ticket) return l.progress ?? "Waiting…";
  if (l.arriving) return "Arriving…";
  const s = l.status;
  switch (s?.state) {
    case undefined:
      return "Sending to the relay…";
    case "depositing":
      // Its answer was lost (RelayStatus.unsure): it is being looked for, never "Sending" or "slower than usual".
      if (s.unsure === "unknown") return "Not confirmed yet";
      if (s.unsure === "checking") return "Checking whether it went through…";
      return "Sending to the relay…";
    case "waiting-bucket":
      return s.bucketFill ? `In the relay · batch ${s.bucketFill.have} of ${s.bucketFill.need}` : "In the relay";
    case "waiting-delay":
      return s.readyAt ? `Random wait · about ${Math.max(1, Math.round((s.readyAt - now) / 1000))} s` : "Random wait";
    case "withdrawing":
      // Held (RelayStatus.blocked): the block below says why and what to do; never just "Withdrawing…" forever.
      if (s.blocked) return s.blocked.action === "top-up" ? "Waiting for the network fee" : "Not withdrawn yet";
      // A withdrawal that failed and is tried again on the next check: the core's reason, never a bare "Withdrawing…".
      if (s.detail && /^Not withdrawn yet/.test(s.detail)) return `Not withdrawn yet: ${s.detail.replace(/^Not withdrawn yet[^:]*: /, "").replace(/\.$/, "")}. Trying again…`;
      return "Withdrawing…";
    case "unwrapping":
      return "Arriving…";
    case "done":
      return "Arrived";
    case "failed":
      return `Failed: ${s.detail ?? "the relay couldn't finish it"}`;
  }
}

/** After a reload: the account transfers still under way, rebuilt from the core's list, grouped by batch. */
async function rebuildBatches() {
  const snap = await getSnap();
  const main = snap.keys.address();
  if (main !== batchOwner) {
    batchOwner = main;
    setBatches([]);
  }
  // A send under way: its tickets join its own block when it resolves.
  if (batches.some((b) => b.sending)) return;
  const tickets = (await snap.subWallets.transfers()).filter(
    (t) => t.subWallet !== undefined && t.receive === undefined && Date.now() - t.createdAt < REBUILD_WITHIN_MS,
  );
  const known = new Set(batches.flatMap((b) => b.lines.map((l) => l.ticket?.id)).filter(Boolean));
  const groups = new Map<string, RelayTicket[]>();
  for (const t of tickets) {
    if (known.has(t.id)) continue;
    const key = t.batch ?? t.id;
    if (batches.some((b) => b.key === key)) continue;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  const found: Batch[] = [];
  for (const [key, group] of groups) {
    const lines: Line[] = [];
    for (const t of group) lines.push({ asset: t.asset, amount: t.amount, ticket: t, status: await pollRelay(t).catch(() => undefined) });
    // Finished before this page was opened: nothing to follow.
    if (lines.every(lineFinal)) continue;
    found.push({ key, index: group[0]!.subWallet!, direction: group[0]!.direction, lines, startedAt: Math.min(...group.map((t) => t.createdAt)), sending: false });
  }
  if (found.length) setBatches([...batches, ...found]);
}

// ------------------------------------------------------------------ small parts

function CopyButton({ address, name, className = "" }: { address: string; name: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={`key sm acctCopy ${className}`.trim()}
      aria-label={copied ? "Copied" : `Copy address of ${name}`}
      title={address}
      onClick={async (e) => {
        e.stopPropagation();
        try {
          await navigator.clipboard.writeText(address);
          setCopied(true);
          setTimeout(() => setCopied(false), 1400);
        } catch {}
      }}
    >
      <span className={copied ? undefined : "mono"}>{copied ? "Copied" : short(address)}</span>
      {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
    </button>
  );
}

/** One token row of a form: what the row holds and what it is being checked against. */
interface Row {
  key: number;
  asset: AssetSymbol;
  text: string;
  /** Move back: Max was pressed (and the amount not typed over since): "all it holds", resolved by the core. */
  max?: boolean;
}
let rowKey = 0;
const newRow = (asset: AssetSymbol, text = ""): Row => ({ key: ++rowKey, asset, text });

/** The amount typed, or the reason it can't be used. */
function parseRow(r: Row): { value: bigint } | { error: string } {
  const text = r.text.trim();
  if (!text) return { error: "Enter an amount" };
  try {
    const value = parseAmount(text, decimalsOf(r.asset));
    return value > 0n ? { value } : { error: "Enter an amount" };
  } catch (e) {
    return { error: /decimal/i.test(errorText(e)) ? `At most ${decimalsOf(r.asset)} decimals` : "Enter an amount" };
  }
}

// ------------------------------------------------------------------ the add-funds / move-back form

type FormKind = "fund" | "return";
interface FormSpec {
  index: number;
  kind: FormKind;
  rows: Row[];
}

function MoveForm({
  account,
  kind,
  initial,
  privateBalances,
  close,
  started,
  changed,
  openFund,
  movedBack,
}: {
  account: AccountView;
  kind: FormKind;
  initial: Row[];
  /** The private balance (fund: what each row may use); null while it is read. */
  privateBalances: Balance[] | null;
  close: () => void;
  /** The deposits went out (the batch key). */
  started: () => void;
  changed: () => void;
  /** "Add USDC" when the account can't pay a network fee: this account's add-funds form with these rows. */
  openFund: (rows: Row[]) => void;
  /** A move back ended (sent or failed): the card checks for funds left in private form. */
  movedBack?: (ok: boolean) => void;
}) {
  const { hidden } = useHideBalances();
  const fund = kind === "fund";
  const name = account.label;
  const held = (asset: AssetSymbol) => account.balances.find((b) => b.asset === asset)?.amount ?? 0n;
  const priv = (asset: AssetSymbol) => (privateBalances ? (privateBalances.find((b) => b.asset === asset)?.amount ?? 0n) : null);
  /**
   * What Max starts from: the whole private balance, or all the account holds. Moving back, the core decides what Max
   * really moves (quoteReturn: everything the network fee doesn't need, from a live quote), shown under the row.
   */
  const maxOf = (asset: AssetSymbol): bigint | null => (fund ? priv(asset) : held(asset));
  // The tokens a row may pick: fund: every relay token, those in the private balance first. Return: every relay token
  // the account holds (dust included: the core says when it is about what moving it costs).
  const choices: AssetSymbol[] = useMemo(() => {
    if (fund) {
      const has = (a: AssetSymbol) => (priv(a) ?? 0n) > 0n;
      return [...RELAY_ASSETS.filter(has), ...RELAY_ASSETS.filter((a) => !has(a))];
    }
    return RELAY_ASSETS.filter((a) => held(a) > 0n);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fund, privateBalances, account]);
  const [rows, setRows] = useState<Row[]>(() => (initial.length ? initial : choices[0] ? [newRow(choices[0])] : []));
  const [quotes, setQuotes] = useState<Record<number, FundQuote | undefined>>({});
  /** Move back: what each row would move (Max resolved) and any problem, and the network fee, read for these rows. */
  const [back, setBack] = useState<{ key: string; items: Record<number, ReturnQuote | undefined>; fee: NetworkFee | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState("");
  /** The failure was "no one can pay the network fee": offer Add USDC and the gas account. */
  const [noPayer, setNoPayer] = useState(false);
  /** The failure was the main account's own fee (adding funds): the faucet, the gas account or the switch. */
  const [mainGas, setMainGas] = useState(false);
  // Once the sheet is confirmed and the deposits go out, the progress block below takes over; the form comes back
  // with its rows if nothing could be sent.
  const [sending, setSending] = useState(false);
  // Prices for the spending limits, read once the form opens (the core caches them), so the submit doesn't wait.
  const prices = useRef<Partial<Record<AssetSymbol, number>> | null>(null);
  useEffect(() => {
    if (!fund) return;
    void getSnap()
      .then((s) => s.balances.prices())
      .then((p) => void (prices.current = p), () => undefined);
  }, [fund]);

  /**
   * Max of a row: "all it holds" for the core, which moves everything the network fee doesn't need (whole units; the
   * fee left behind when it is paid in that token, from a live quote).
   */
  const isMax = (r: Row, value: bigint) => !fund && (!!r.max || value === maxOf(r.asset));
  const returnItemsOf = (list: { r: Row; value: bigint }[]) => list.map(({ r, value }) => (isMax(r, value) ? { asset: r.asset } : { asset: r.asset, amount: value }));

  // Fees and what arrives (fund) or what moves and its network fee (move back), from the core: debounced, display
  // only (the submit checks again).
  const checkable = rows.map((r) => ({ r, p: parseRow(r) })).filter((x): x is { r: Row; p: { value: bigint } } => "value" in x.p);
  const quoteKey = checkable.map((x) => `${x.r.key}:${x.r.asset}:${x.p.value}${x.r.max ? ":max" : ""}`).join("|");
  useEffect(() => {
    if (!quoteKey) return;
    let live = true;
    const list = checkable.map((x) => ({ r: x.r, value: x.p.value }));
    const t = setTimeout(() => {
      void getSnap()
        .then(async (s) => {
          if (fund) {
            const qs = await s.subWallets.quoteFund(account.index, list.map((x) => ({ asset: x.r.asset, amount: x.value })));
            if (!live) return;
            const next: Record<number, FundQuote | undefined> = {};
            list.forEach((x, i) => (next[x.r.key] = qs[i]));
            setQuotes(next);
          } else {
            const q = await s.subWallets.quoteReturn(account.index, returnItemsOf(list));
            if (!live) return;
            const items: Record<number, ReturnQuote | undefined> = {};
            list.forEach((x, i) => (items[x.r.key] = q.items[i]));
            setBack({ key: quoteKey, items, fee: q.networkFee });
          }
        })
        .catch(() => undefined);
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteKey, fund, account.index]);

  function rowError(r: Row): string {
    const p = parseRow(r);
    if ("error" in p) return p.error;
    if (fund) {
      const q = quotes[r.key];
      if (q?.problem && q.asset === r.asset && q.amount === p.value) return q.problem;
      const have = priv(r.asset);
      if (have !== null && p.value > have) return `More than your private ${r.asset} (${shown(have, r.asset)})`;
    } else {
      const max = maxOf(r.asset) ?? 0n;
      if (!r.max && p.value > max) return `More than ${name} holds (${shown(held(r.asset), r.asset)} ${r.asset})`;
      const q = back?.key === quoteKey ? back.items[r.key] : undefined;
      if (q?.problem && q.asset === r.asset) return q.problem;
    }
    return "";
  }
  function rowLine(r: Row): string {
    if (!fund) {
      // Max: what the core will really move (everything the network fee doesn't need), once it has answered.
      const p = parseRow(r);
      const q = back?.key === quoteKey ? back.items[r.key] : undefined;
      if ("value" in p && isMax(r, p.value) && q && q.asset === r.asset && !q.problem && q.amount > 0n && q.amount < p.value)
        return `Moves ${shown(q.amount, r.asset)} ${r.asset}: the rest stays for the network fee · arrives encrypted in your private balance`;
      return "No relay fee · arrives encrypted in your private balance";
    }
    const p = parseRow(r);
    const q = quotes[r.key];
    if (!("value" in p) || !q || q.asset !== r.asset || q.amount !== p.value) return "";
    const arrives = `${shown(q.receive, r.asset)} ${r.asset} arrives`;
    return q.fee > 0n ? `Relay fee ${shown(q.fee, r.asset)} ${r.asset} · ${arrives}` : `No relay fee · ${arrives}`;
  }
  const errors = rows.map(rowError);
  const used = new Set(rows.map((r) => r.asset));
  const canAdd = choices.some((a) => !used.has(a));
  const ready = rows.length > 0 && errors.every((e) => !e) && !busy;
  const setRow = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const backFee = !fund && back?.key === quoteKey ? back.fee : null;

  async function submit() {
    setBusy(true);
    setMessage("");
    setFailure("");
    setNoPayer(false);
    setMainGas(false);
    const parsed = rows.map((r) => ({ r, value: (parseRow(r) as { value: bigint }).value }));
    const items = parsed.map((x) => ({ asset: x.r.asset, amount: x.value }));
    const words = items.map((x) => ({ asset: x.asset, amount: shown(x.amount, x.asset) }));
    const key = `pending-${Date.now()}`;
    let opened = false;
    const open = () => {
      if (opened) return;
      opened = true;
      setSending(true);
      setBatches([
        ...batches,
        { key, index: account.index, direction: fund ? "to-sub-wallet" : "to-main", lines: items.map((x) => ({ ...x })), startedAt: Date.now(), sending: true },
      ]);
      started();
    };
    const onItemProgress = (i: number, p: Progress) => {
      open();
      patchBatch(key, (b) => ({ ...b, lines: b.lines.map((l, j) => (j === i && !l.ticket ? withProgress(l, p) : l)) }));
    };
    try {
      const snap = await getSnap();
      let result: MultiResult;
      if (fund) {
        // The form's own quotes when they are for exactly these rows and recent: no second read before the sheet.
        const now = Date.now();
        const reused = parsed.map((x) => quotes[x.r.key]);
        const fresh = reused.every((q, i) => q && q.asset === items[i]!.asset && q.amount === items[i]!.amount && now - q.at < QUOTE_FRESH_MS);
        const qs = fresh ? (reused as FundQuote[]) : await snap.subWallets.quoteFund(account.index, items);
        if (qs.some((q) => q.problem)) {
          const next: Record<number, FundQuote | undefined> = {};
          rows.forEach((r, i) => (next[r.key] = qs[i]));
          setQuotes(next);
          setBusy(false);
          return;
        }
        // Spending limits from Profile, in dollars at today's prices: the main account's, then this account's. The
        // whole move counts as one (one sheet). No price: NaN, so a set limit refuses rather than counting it as $0.
        const p = prices.current ?? (await snap.balances.prices());
        const dollars = items.reduce((t, x) => t + worthOf(x.amount, p[x.asset]), 0);
        const main = snap.keys.address();
        checkOutgoing(main, dollars);
        checkIncoming(account.address, dollars, account.totalUsd);
        const intent = fundManyIntent(account, words.map((w, i) => ({ ...w, quote: qs[i]! })));
        result = await snap.subWallets.fundMany(account.index, items, { intent, onItemProgress, quotes: qs });
        const sent = result.tickets.reduce((t, x) => t + worthOf(x.amount, p[x.asset]), 0);
        recordSpend(main, sent);
        recordSpend(account.address, sent);
      } else {
        // Max of a token: "all it holds", so dust read since doesn't stay behind (and the core leaves the fee when
        // it is paid in that token). One sheet and one transaction for every token.
        // A Max row says what the core will really move (its fresh quote) and that the rest stays for the fee.
        const resolved = back?.key === quoteKey ? back.items : undefined;
        const sheetWords = parsed.map((x, i) => {
          const q = resolved?.[x.r.key];
          if (!isMax(x.r, x.value) || !q || q.asset !== x.r.asset || q.problem || q.amount <= 0n || q.amount >= x.value) return words[i]!;
          const note = x.r.asset === "BNB" ? "(a little BNB stays for its fee)" : `(the network fee stays behind in ${x.r.asset})`;
          return { asset: x.r.asset, amount: shown(q.amount, x.r.asset), note };
        });
        const intent = returnManyIntent(account, sheetWords);
        result = await snap.subWallets.returnMany(account.index, returnItemsOf(parsed), { intent, onItemProgress });
      }
      open();
      let k = 0;
      const failedAt = new Map(result.failed.map((f) => [f.i, f.error]));
      patchBatch(key, (b) => ({
        ...b,
        key: result.batch,
        sending: false,
        // The ticket's amount is what really went (a Max that left the network fee behind moves a little less).
        lines: b.lines.map((l, i) => {
          if (failedAt.has(i)) return { ...l, error: failedAt.get(i) };
          const ticket = result.tickets[k++];
          return { ...l, ticket, amount: ticket?.amount ?? l.amount, progress: undefined };
        }),
      }));
      changed();
      if (!fund) {
        void refreshAccount(account.index);
        movedBack?.(result.failed.length === 0);
      }
      close();
    } catch (e) {
      // Nothing was sent: the batch block goes, the form stays with its rows.
      setBatches(batches.filter((b) => b.key !== key));
      setSending(false);
      if (rejected(e)) setMessage("Cancelled. Nothing was sent.");
      else {
        setNoPayer(isNoFeePayer(e));
        setMainGas(mainGasHelp(e));
        setFailure(errorText(e, "Couldn't send it. Nothing was sent. Try again."));
        if (!fund) movedBack?.(false);
      }
    } finally {
      setBusy(false);
    }
  }

  const title = fund ? `Add funds to ${name}` : "Move to your private balance";
  return (
    <form
      className="acctForm"
      hidden={sending}
      aria-label={title}
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) void submit();
      }}
    >
      <h3>
        <span className={`acctFormIco ${fund ? "mint" : "lilac"}`} aria-hidden>
          {fund ? <ArrowDownToLine size={16} /> : <ArrowUpFromLine size={16} />}
        </span>
        {title}
      </h3>
      {/* Only when it really holds nothing: dust shows as a row, with the core's words when moving it costs about as much. */}
      {!fund && !choices.length && !account.balances.some((b) => b.amount > 0n) && <p className="acctMuted">{name} holds nothing to move.</p>}
      <ul className="acctRows">
        {rows.map((r, n) => {
          const err = errors[n];
          const line = err ? "" : rowLine(r);
          const max = maxOf(r.asset);
          return (
            <li key={r.key} className="acctRow">
              <div className="acctRowMain">
                <select
                  aria-label={`Token ${n + 1}`}
                  value={r.asset}
                  disabled={busy}
                  onChange={(e) => setRow(r.key, { asset: e.target.value as AssetSymbol, text: "", max: false })}
                >
                  {[...new Set([r.asset, ...choices])].map((a) => {
                    const amount = fund ? priv(a) : held(a);
                    const label = fund
                      ? amount === null
                        ? `${a} · private …`
                        : amount > 0n
                          ? `${a} · private ${mask(hidden, shown(amount, a))}`
                          : `${a} · none`
                      : `${a} · ${mask(hidden, shown(amount ?? 0n, a))}`;
                    return (
                      <option key={a} value={a} disabled={a !== r.asset && used.has(a)} className={fund && amount === 0n ? "none" : undefined}>
                        {label}
                      </option>
                    );
                  })}
                </select>
                <input
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder="0"
                  aria-label={`Amount of ${r.asset} to ${fund ? "add" : "move"}`}
                  aria-invalid={!!err && !!r.text}
                  value={r.text}
                  disabled={busy}
                  onChange={(e) => setRow(r.key, { text: e.target.value, max: false })}
                />
                <button type="button" className="key sm acctMax" disabled={busy || !max} onClick={() => max && setRow(r.key, { text: formatAmount(max, decimalsOf(r.asset)).replace(/,/g, ""), max: !fund })}>
                  Max
                </button>
                {rows.length > 1 && (
                  <button type="button" className="key icon sm acctRemove" aria-label={`Remove ${r.asset}`} disabled={busy} onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}>
                    <X size={16} aria-hidden />
                  </button>
                )}
              </div>
              {err && r.text ? (
                <p className="acctRowError">{err}</p>
              ) : err && !r.text ? null : line ? (
                <p className="acctRowLine">{line}</p>
              ) : null}
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        className="key ghost sm acctAddRow"
        disabled={busy || !canAdd}
        onClick={() => {
          const next = choices.find((a) => !used.has(a));
          if (next) setRows((rs) => [...rs, newRow(next)]);
        }}
      >
        <Plus size={16} aria-hidden /> Add another token
      </button>
      <p className="acctFoot">{fund ? `From your private balance · ${usually("to-sub-wallet")}` : `Back to your private balance, encrypted · ${usually("to-main")}`}</p>
      {backFee && <p className="acctMuted acctFeeLine">{feeLine(backFee)}</p>}
      {message && (
        <p className="acctMuted" role="status">
          {message}
        </p>
      )}
      {failure && (
        <div className="acctError" role="alert">
          <span>{failure}</span>
          {noPayer && <AccountFeeActions text={failure} addUsdc={() => openFund([newRow("USDC")])} className="key sm" />}
          {mainGas && <MainGasActions className="key sm" />}
        </div>
      )}
      <div className="acctFormButtons">
        <button type="button" className="key" onClick={close} disabled={busy}>
          Cancel
        </button>
        <button type="submit" className="key primary" disabled={!ready}>
          {busy ? (fund ? "Adding…" : "Moving…") : fund ? "Add funds" : "Move to private balance"}
        </button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------ transfers block

function BatchBlock({ batch, name, now, back, reopen }: { batch: Batch; name: string; now: number; back?: { appName: string; go: () => void }; reopen: (asset: AssetSymbol, amount: bigint) => void }) {
  const fund = batch.direction === "to-sub-wallet";
  // Still open while its arrival is taken in (the balances read again): "Arrived" only once they show it.
  const open = batchOpen(batch) || (!!batch.settling && !batch.settled);
  const allDone = !open && batch.lines.every((l) => l.status?.state === "done");
  const notSent = batch.lines.filter((l) => l.error);
  const elapsed = Math.max(0, now - batch.startedAt);
  const minutes = Math.floor(elapsed / 60_000);
  // What arrived: funding pays out less the relay's fee (moving back has none).
  const arrived = (l: Line) => (fund ? l.amount - (relayOf(l.asset)?.fee ?? 0n) : l.amount);
  const summary = itemList(batch.lines.map((l) => ({ asset: l.asset, amount: shown(arrived(l), l.asset) })));
  const dismiss = () => patchBatch(batch.key, (b) => ({ ...b, dismissed: true }));
  const crowdHeld = batch.lines.find((l) => l.status?.state === "waiting-bucket" && l.status.crowd && l.status.crowd.have < l.status.crowd.need);
  // Withdrawals that can't go on their own (RelayStatus.blocked): the real reason, that the funds are safe, and a button.
  const held = batch.lines.filter((l) => l.ticket && l.status?.blocked && !lineFinal(l));
  const block = held.find((l) => l.status?.blocked?.action === "top-up")?.status?.blocked ?? held[0]?.status?.blocked;
  // A withdrawal that keeps failing says its last error once it is slow (the core retries it meanwhile).
  const lastError = batch.lines.map((l) => l.status?.detail).find((d) => !!d && /^Not withdrawn yet/.test(d));
  // Deposits whose answer was lost (RelayStatus.unsure): looked for on every check; past their deadline with no answer,
  // the funds are either still where they came from or safe in the relay, and Retry looks again now.
  const unsure = batch.lines.filter((l) => l.ticket && l.status?.unsure && !lineFinal(l));
  const unconfirmed = unsure.filter((l) => l.status?.unsure === "unknown");
  const [retrying, setRetrying] = useState("");
  const [retryError, setRetryError] = useState("");
  const [checking, setChecking] = useState(false);
  async function checkAgain() {
    setChecking(true);
    try {
      const snap = await getSnap();
      const list = unconfirmed.map((l) => l.ticket!);
      // No sheet: these have no withdrawal yet, so retryWithdrawals only looks for the deposits again (Retry skips the pacing).
      const out = snap.subWallets.retryWithdrawals ? await snap.subWallets.retryWithdrawals(list) : await Promise.all(list.map((t) => pollRelay(t)));
      patchBatch(batch.key, (b) => ({ ...b, lines: b.lines.map((l) => {
        const i = list.findIndex((t) => t.id === l.ticket?.id);
        return i >= 0 && out[i] ? { ...l, status: out[i] } : l;
      }) }));
    } catch {
      // The next check tries again on its own.
    } finally {
      setChecking(false);
    }
  }
  async function retry() {
    setRetryError("");
    setRetrying("Checking the network fee…");
    try {
      const snap = await getSnap();
      if (!snap.subWallets.retryWithdrawals) throw new Error("Retry isn't available here");
      const list = held.map((l) => l.ticket!);
      // The user asked: a network fee the gas account can't pay gets its own sheet (a top-up first), then each goes.
      const out = await snap.subWallets.retryWithdrawals(list, { onProgress: (p: Progress) => setRetrying(p.detail ?? (p.step === "encrypting" ? "Hiding the amount…" : "Withdrawing…")) });
      patchBatch(batch.key, (b) => ({ ...b, lines: b.lines.map((l) => {
        const i = list.findIndex((t) => t.id === l.ticket?.id);
        return i >= 0 && out[i] ? { ...l, status: out[i] } : l;
      }) }));
    } catch (e) {
      setRetryError(rejected(e) ? "Cancelled. Nothing was sent." : errorText(e, "Couldn't withdraw it. Nothing was sent."));
    } finally {
      setRetrying("");
    }
  }
  const heldText = itemList(held.map((l) => ({ asset: l.asset, amount: shown(l.amount, l.asset) })));
  return (
    <section className={`acctBatch${open ? " open" : ""}`} aria-label={fund ? `Adding funds to ${name}` : `Moving to your private balance from ${name}`}>
      <h3>
        <span className={`acctFormIco ${fund ? "mint" : "lilac"}`} aria-hidden>
          {fund ? <ArrowDownToLine size={16} /> : <ArrowUpFromLine size={16} />}
        </span>
        <span className="acctBatchTitle">{fund ? `Adding funds to ${name}` : `Moving to your private balance from ${name}`}</span>
        {open && (
          <span className="chip nym">
            <Hops />
            Through the relay
          </span>
        )}
      </h3>
      <ul className="acctLines">
        {batch.lines.map((l, i) => {
          const done = l.status?.state === "done";
          const failed = !!l.error || l.status?.state === "failed";
          return (
            <li key={l.ticket?.id ?? i} className={done ? "done" : failed ? "failed" : ""}>
              <TokenIcon symbol={l.asset} size={24} />
              <span className="acctLineAmount">
                {shown(l.amount, l.asset)} {l.asset}
              </span>
              <span className="acctLineState">
                {done ? <Check size={15} aria-hidden /> : !failed && <i className="acctLineDot" aria-hidden />}
                {lineText(l, now)}
                {/* "Arrived · via Nym": the account's side of the transfer was read and sent through the mixnet. */}
                {fund && (done || l.arriving) && <ViaNym before=" · " />}
              </span>
              {/* Before the ticket: what has been sent so far ("Sent", not "Deposit": it may be a network-fee top-up or an
                  approval). After it: the deposit and withdrawal, and any other transaction the move sent first. */}
              {l.ticket ? (
                <>
                  <RelayTxLinks ticket={l.ticket} status={l.status} className="" />
                  <TxLink hashes={otherSent(l)} label="Also sent" />
                </>
              ) : (
                <TxLink hashes={l.sentHashes} label="Sent" />
              )}
              {failed && !l.error && (
                <button type="button" className="key sm" onClick={() => reopen(l.asset, l.amount)}>
                  Try {l.asset} again
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {crowdHeld?.ticket && crowdHeld.status?.crowd && (
        <SmallCrowdStep
          have={crowdHeld.status.crowd.have}
          need={crowdHeld.status.crowd.need}
          who={fund ? name : "this transfer"}
          onContinue={async () => {
            await (await getSnap()).subWallets.acceptSmallCrowd?.(crowdHeld.ticket!);
          }}
        />
      )}
      {block && (
        <div className="acctError acctOnHold" role="alert" aria-label="Withdrawal on hold">
          <span>
            {block.reason}. {heldText} {held.length === 1 ? "is" : "are"} safe in the relay, locked to your wallet: nothing is lost.
          </span>
          <span className="acctNoticeButtons">
            <button type="button" className="key sm primary" disabled={!!retrying} onClick={() => void retry()}>
              {retrying || (block.action === "top-up" ? "Top up and retry" : "Retry")}
            </button>
            {block.action === "top-up" && (
              <button type="button" className="key sm" onClick={openGasAccount}>
                Gas account
              </button>
            )}
          </span>
          {retryError && <span className="acctRetryError">{retryError}</span>}
        </div>
      )}
      {unconfirmed.length > 0 && (
        <div className="acctError acctOnHold" role="alert" aria-label="Not confirmed yet">
          <span>
            Couldn&apos;t confirm yet whether {itemList(unconfirmed.map((l) => ({ asset: l.asset, amount: shown(l.amount, l.asset) })))} reached the relay. {unconfirmed.length === 1 ? "It is" : "They are"} either still{" "}
            {fund ? "in your private balance" : `in ${name}`} or safe in the relay, locked to your wallet: nothing is lost. SNAP! keeps checking.
          </span>
          <span className="acctNoticeButtons">
            <button type="button" className="key sm primary" disabled={checking} onClick={() => void checkAgain()}>
              {checking ? "Checking…" : "Retry"}
            </button>
          </span>
        </div>
      )}
      {notSent.map((l) => (
        <p key={l.asset} className="acctError" role="alert">
          {l.asset}: not sent ({l.error}). The rest is on its way.
        </p>
      ))}
      {open ? (
        <>
          <p className="acctMuted">
            {minutes < 1 ? "Less than 1 min" : `${minutes} min`} so far · {usually(batch.direction)}
            {/* Never an endless "slower than usual": a held withdrawal says why above; a failing one, its last error. */}
            {!block && !unsure.length && elapsed > SLOW_MS[batch.direction] ? (lastError ? `. Slower than usual: ${lastError.replace(/^Not withdrawn yet[^:]*: /, "")}` : ". Slower than usual.") : ""}
          </p>
          <p className="acctMuted">You can leave this page. SNAP! keeps moving it while the wallet is open.</p>
          {back && (
            <button type="button" className="key sm" onClick={back.go}>
              Back to {back.appName}
            </button>
          )}
        </>
      ) : allDone ? (
        <div className="acctNotice" role="status">
          <span className="ico mint" aria-hidden>
            <Check />
          </span>
          <span>{fund ? `Arrived in ${name}: ${summary}.` : `Back in your private balance: ${summary}.`}</span>
          <span className="acctNoticeButtons">
            {back && (
              <button type="button" className="key sm" onClick={back.go}>
                Back to {back.appName}
              </button>
            )}
            <button type="button" className="key sm ghost" onClick={dismiss}>
              Dismiss
            </button>
          </span>
        </div>
      ) : (
        <button type="button" className="key sm ghost" onClick={dismiss}>
          Dismiss
        </button>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ one account

function AccountRow({
  account,
  expanded,
  selected = false,
  toggle,
  form,
  setForm,
  privateBalances,
  batches: mine,
  now,
  back,
  changed,
  notice,
  clearNotice,
  duplicate,
  openedAt,
}: {
  account: AccountView;
  expanded: boolean;
  /** The account the card deck shows in front. */
  selected?: boolean;
  toggle: () => void;
  form: FormSpec | null;
  setForm: (f: FormSpec | null) => void;
  privateBalances: Balance[] | null;
  batches: Batch[];
  now: number;
  back?: { appName: string; go: () => void };
  changed: () => void;
  notice: string;
  clearNotice: () => void;
  duplicate: (name: string, index: number) => boolean;
  /** When the page was opened: "Back to <app>" shows only on transfers started since (the app sent the user here). */
  openedAt: number;
}) {
  const { hidden } = useHideBalances();
  const { updating, error, refresh } = useAccount(account.index);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(account.label);
  const [renameError, setRenameError] = useState("");
  const [saving, setSaving] = useState(false);
  const name0 = account.label;
  const unknown = unread(account);
  const used = usedInText(account);
  const adding = mine.some((b) => batchOpen(b) && b.direction === "to-sub-wallet");
  const moving = mine.some((b) => batchOpen(b) && b.direction === "to-main");
  const balances = [...account.balances].sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
  const reading = !!account.pending && !unknown;
  const plan = useFeePlan(expanded ? account.index : null);
  // Opened: read it now (through Nym outside Fast), unless it was read a moment ago.
  useEffect(() => {
    if (expanded) openedAccount(account.index);
  }, [expanded, account.index]);
  const openForm = (kind: FormKind, rows: Row[] = []) => {
    clearNotice();
    setForm({ index: account.index, kind, rows });
  };
  // Funds left at the account in private form (a move back that made them private but didn't reach the relay): read
  // with the account's own key when the card is opened, and again after a move back that failed.
  const [privateHeld, setPrivateHeld] = useState<Balance[]>([]);
  const [heldCheck, setHeldCheck] = useState(0);
  useEffect(() => {
    if (!expanded) return;
    let live = true;
    void getSnap()
      .then((s) => s.subWallets.privateHeld(account.index))
      .then((list) => live && setPrivateHeld(list.filter((b) => b.amount > 0n)), () => undefined);
    return () => {
      live = false;
    };
  }, [expanded, account.index, heldCheck]);
  const [heldBusy, setHeldBusy] = useState("");
  const [heldError, setHeldError] = useState("");
  const [heldNoPayer, setHeldNoPayer] = useState(false);
  /** Sends what the account holds of `asset` in private form to the private balance: the same sheet as a move back. */
  async function sendHeld(b: Balance) {
    setHeldBusy(b.asset);
    setHeldError("");
    setHeldNoPayer(false);
    const key = `pending-held-${Date.now()}`;
    const words = [{ asset: b.asset, amount: shown(b.amount, b.asset) }];
    let opened = false;
    const open = () => {
      if (opened) return;
      opened = true;
      setBatches([...batches, { key, index: account.index, direction: "to-main", lines: [{ asset: b.asset, amount: b.amount }], startedAt: Date.now(), sending: true }]);
    };
    try {
      const snap = await getSnap();
      const result = await snap.subWallets.returnMany(account.index, [{ asset: b.asset, private: true }], {
        intent: returnManyIntent(account, words),
        onItemProgress: (_i, p) => {
          open();
          patchBatch(key, (x) => ({ ...x, lines: x.lines.map((l) => (l.ticket ? l : withProgress(l, p))) }));
        },
      });
      open();
      patchBatch(key, (x) => ({
        ...x,
        key: result.batch,
        sending: false,
        lines: x.lines.map((l, i) => (result.failed[0] ? { ...l, error: result.failed[0].error } : { ...l, ticket: result.tickets[i], progress: undefined })),
      }));
      setPrivateHeld((list) => list.filter((x) => x.asset !== b.asset));
      changed();
    } catch (e) {
      setBatches(batches.filter((x) => x.key !== key));
      if (!rejected(e)) {
        setHeldNoPayer(isNoFeePayer(e));
        setHeldError(errorText(e, "Couldn't send it. Nothing was sent. Try again."));
      }
    } finally {
      setHeldBusy("");
    }
  }
  return (
    <li id={`account-${account.index}`} className={`acctItem${expanded ? " open" : ""}${selected ? " on" : ""}`}>
      <div className="acctHead" onClick={toggle}>
        <AccountMini account={account} />
        <div className="acctTitle">
          <h2>
            <button type="button" aria-expanded={expanded} onClick={(e) => (e.stopPropagation(), toggle())}>
              {name0}
            </button>
          </h2>
          <div className="acctSub">
            {used && <span className="acctUsed">{used}</span>}
            {/* On a phone the row keeps to its name and app; the address key moves into the open account. */}
            <CopyButton address={account.address} name={name0} className={used ? "inRow" : undefined} />
            {adding && <span className="chip accounts acctBadge">Adding funds…</span>}
            {moving && <span className="chip nym acctBadge">Moving to private…</span>}
          </div>
        </div>
        <strong className={`acctTotal${unknown || reading ? " muted" : ""}`} title={unknown ? "Its balance couldn't be read just now" : undefined}>
          {unknown ? "Unavailable" : reading ? "Reading…" : mask(hidden, usd(account.totalUsd))}
        </strong>
        <ChevronDown size={18} className="acctChevron" aria-hidden />
      </div>

      {notice && (
        <div className="acctNotice" role="status">
          <span className="ico mint" aria-hidden>
            <Check />
          </span>
          <span>{notice}</span>
          {back && (
            <span className="acctNoticeButtons">
              <button type="button" className="key sm" onClick={back.go}>
                Back to {back.appName}
              </button>
            </span>
          )}
        </div>
      )}

      {expanded && (
        <div className="acctBody">
          {unknown ? (
            <div className="acctUnavailable" role="alert">
              <span>Balance unavailable</span>
              <button type="button" className="key sm" disabled={updating} onClick={() => void refresh()}>
                {updating ? "Reading…" : "Try again"}
              </button>
            </div>
          ) : (
            <>
              {used && <CopyButton address={account.address} name={name0} className="inBody" />}
              <div className="acctHoldHead">
                <span className="acctHoldLabel">Holdings · public at this address</span>
                {updating || reading ? (
                  <small className="acctMuted">
                    Updating…
                    <ViaNym before=" · " />
                  </small>
                ) : error ? (
                  <small className="acctMuted">
                    Couldn&apos;t refresh ·{" "}
                    <button type="button" className="acctLink" onClick={() => void refresh()}>
                      Try again
                    </button>
                  </small>
                ) : (
                  // "$12.83 · via Nym · 20 s ago": how this account was read, and when.
                  <small className="acctMuted acctReadLine">
                    {mask(hidden, usd(account.totalUsd))}
                    <ViaNym before=" · " />
                    {account.balancesAt ? ` · ${agoText(account.balancesAt)}` : ""}
                  </small>
                )}
              </div>
              <table className="acctTable">
                <thead>
                  <tr>
                    <th scope="col">Coin</th>
                    <th scope="col" className="num">
                      Amount
                    </th>
                    <th scope="col" className="num">
                      Value
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {balances.map((b) => (
                    <tr key={b.asset}>
                      <td>
                        <span className="acctCoin">
                          <TokenIcon symbol={b.asset} size={28} />
                          <span>
                            <strong>{b.asset}</strong>
                            <small>{displayName(b.asset)}</small>
                          </span>
                        </span>
                      </td>
                      <td className="num">{mask(hidden, formatAmount(b.amount, decimalsOf(b.asset), b.asset === "USDC" ? 2 : 6))}</td>
                      <td className="num">{b.usd === null ? "–" : mask(hidden, usd(b.usd))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {plan && (
                <InfoRow icon={<Fuel />} tone="butter" className={`acctGas${plan.payer === "none" ? " acctGasNone" : ""}`}>
                  {plan.payer === "none" ? (
                    // The gas account helps an account only with the switch and the station on (live/sponsor.ts).
                    <>
                      {plan.text} ·{" "}
                      <button type="button" className="acctLink" onClick={() => openForm("fund", [newRow("USDC")])}>
                        Add USDC
                      </button>{" "}
                      or BNB
                      {!autoGasEnabled() ? (
                        <>
                          , or{" "}
                          <button type="button" className="acctLink" onClick={openGasAccount}>
                            turn on Cover network fees automatically
                          </button>
                        </>
                      ) : gasStationOn() !== false ? (
                        <>
                          , or{" "}
                          <button type="button" className="acctLink" onClick={openGasAccount}>
                            top up your gas account
                          </button>
                        </>
                      ) : null}
                    </>
                  ) : plan.uncertain ? (
                    <>
                      {plan.text} ·{" "}
                      <button type="button" className="acctLink" onClick={openGasAccount}>
                        check your gas account
                      </button>
                    </>
                  ) : (
                    plan.text
                  )}
                </InfoRow>
              )}
              {privateHeld.map((b) => (
                <p key={b.asset} className="acctHeld">
                  {mask(hidden, shown(b.amount, b.asset))} {b.asset} is at {name0} in private form ·{" "}
                  <button type="button" className="acctLink" disabled={!!heldBusy} onClick={() => void sendHeld(b)}>
                    {heldBusy === b.asset ? "Sending…" : "Send it to your private balance"}
                  </button>
                </p>
              ))}
              {heldError && (
                <div className="acctError" role="alert">
                  <span>{heldError}</span>
                  {heldNoPayer && <AccountFeeActions text={heldError} addUsdc={() => openForm("fund", [newRow("USDC")])} className="key sm" />}
                </div>
              )}
            </>
          )}

          {renaming ? (
            <form
              className="acctRename"
              onSubmit={async (e) => {
                e.preventDefault();
                const next = name.trim().slice(0, NAME_MAX);
                if (!next) return;
                setSaving(true);
                setRenameError("");
                try {
                  await (await getSnap()).subWallets.rename(account.index, next);
                  addAccount({ ...account, label: next });
                  setRenaming(false);
                  changed();
                } catch (err) {
                  setRenameError(errorText(err, "Couldn't rename it. Try again."));
                } finally {
                  setSaving(false);
                }
              }}
            >
              <span className="well acctRenameWell">
                <Pencil size={17} aria-hidden />
                <input aria-label={`New name for ${name0}`} value={name} maxLength={NAME_MAX} autoFocus onChange={(e) => setName(e.target.value)} />
              </span>
              <button type="button" className="key" onClick={() => setRenaming(false)}>
                Cancel
              </button>
              <button type="submit" className="key primary" disabled={saving || !name.trim()}>
                Save
              </button>
              {name.trim() && name.trim() !== name0 && duplicate(name.trim(), account.index) && <p className="acctMuted">You already have an account named {name.trim()}</p>}
              {renameError && <p className="acctError">{renameError}</p>}
            </form>
          ) : (
            !form && (
              <div className="acctActions">
                <button type="button" className="key primary acctAdd" onClick={() => openForm("fund")}>
                  <Plus size={18} aria-hidden /> Add funds
                </button>
                <button type="button" className="key" disabled={unknown || !account.balances.some((b) => b.amount > 0n)} onClick={() => openForm("return")}>
                  <ArrowUpFromLine size={17} aria-hidden /> Move to private balance
                </button>
                <button
                  type="button"
                  className="key acctRenameKey"
                  title="Rename"
                  onClick={() => {
                    setName(name0);
                    setRenaming(true);
                  }}
                >
                  <Pencil size={16} aria-hidden /> <span className="acctKeyText">Rename</span>
                </button>
              </div>
            )
          )}

          {form && (
            <MoveForm
              key={`${form.kind}-${form.rows.map((r) => r.key).join(",")}`}
              account={account}
              kind={form.kind}
              initial={form.rows}
              privateBalances={privateBalances}
              close={() => setForm(null)}
              started={clearNotice}
              changed={changed}
              openFund={(rows) => openForm("fund", rows)}
              movedBack={(ok) => {
                void loadPlan(account.index);
                if (!ok) setHeldCheck((n) => n + 1);
              }}
            />
          )}
        </div>
      )}

      {mine
        .filter((b) => !b.dismissed)
        .map((b) => (
          <BatchBlock
            key={b.key}
            batch={b}
            name={name0}
            now={now}
            back={b.startedAt >= openedAt ? back : undefined}
            reopen={(asset, amount) => {
              if (!expanded) toggle();
              setForm({ index: account.index, kind: b.direction === "to-sub-wallet" ? "fund" : "return", rows: [newRow(asset, formatAmount(amount, decimalsOf(asset)).replace(/,/g, ""))] });
            }}
          />
        ))}
    </li>
  );
}

// ------------------------------------------------------------------ create

function CreateForm({ initial, existing, cancel, created }: { initial: string; existing: AccountView[]; cancel: () => void; created: (a: AccountView) => void }) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState("");
  const clean = name.trim().slice(0, NAME_MAX);
  const dup = !!clean && existing.some((a) => a.label.trim().toLowerCase() === clean.toLowerCase());
  // The new account's card colour: the next index (accounts keep theirs by index, AccountPicker.tsx accountColor).
  const nextIndex = existing.reduce((m, a) => Math.max(m, a.index + 1), 0);
  useEffect(() => {
    setSlow(false);
    if (!busy) return;
    const t = setTimeout(() => setSlow(true), CREATE_SLOW_MS);
    return () => clearTimeout(t);
  }, [busy]);
  return (
    <form
      className="acctCreate"
      aria-label="Create account"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!clean) return;
        setBusy(true);
        setError("");
        try {
          const w = await (await getSnap()).subWallets.create(clean);
          created(addAccount(w));
        } catch (err) {
          setError(errorText(err, "Couldn't create it. Try again."));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2 className="acctCreateTitle">New account</h2>
      <label className="fieldLabel" htmlFor="acct-create-name">
        Account name
      </label>
      <Well icon={<MiniCard color={accountColor(nextIndex)} letter={(clean[0] ?? "+").toUpperCase()} />}>
        <input id="acct-create-name" autoFocus placeholder="e.g. Trading" value={name} maxLength={NAME_MAX} onChange={(e) => setName(e.target.value)} />
      </Well>
      {dup && <p className="acctMuted">You already have an account named {clean}</p>}
      <p className="acctMuted">A new address from your recovery phrase. Nothing goes on the chain until you add funds.</p>
      {busy && slow && (
        <p className="acctMuted" role="status">
          Checking the new address hasn&apos;t been used before…
        </p>
      )}
      {error && (
        <p className="acctError" role="alert">
          {error}
        </p>
      )}
      <div className="acctFormButtons">
        <button type="button" className="key" onClick={cancel} disabled={busy}>
          Cancel
        </button>
        <button type="submit" className="key primary" disabled={busy || !clean}>
          {busy ? "Creating…" : "Create account"}
        </button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------ the card deck (the page's one object)

const narrowQuery = "(max-width: 520px)";
/** A shorter deck on a phone and in the extension's side panel. */
function useNarrow() {
  return useSyncExternalStore(
    (update) => {
      const m = window.matchMedia(narrowQuery);
      m.addEventListener("change", update);
      return () => m.removeEventListener("change", update);
    },
    () => window.matchMedia(narrowQuery).matches,
    () => false,
  );
}

/** An account as a card face: the drawn value is "…" while it is read and "–" when it couldn't be. */
function cardOf(a: AccountView, front: boolean): AccountCardProps {
  return {
    name: a.label,
    app: usedInText(a) || "Account",
    logo: accountLogo(a, 28),
    value: unread(a) ? "–" : a.pending ? "…" : usd(a.totalUsd),
    address: short(a.address),
    fullAddress: a.address,
    color: accountColor(a.index),
    // Only the front card can be flipped: only it draws its QR code.
    qr: front ? <Qr text={a.address} size={78} label={`QR code of ${a.label}'s address`} /> : undefined,
    back: "Funded privately through the relay. Send only BNB Chain tokens here.",
  };
}

/**
 * The user's accounts as a deck of cards (Objects.tsx CardFan): flick with the arrow keys under it, a swipe or a tap
 * on a side card; Flip (or a tap on the front card) turns it over for the address and its QR code. The deck is
 * aria-hidden: the list below is the real content, and the keys say which account is in front.
 */
function AccountDeck({ accounts, at, flipped, go, flip }: { accounts: AccountView[]; at: number; flipped: boolean; go: (i: number) => void; flip: () => void }) {
  const { hidden } = useHideBalances();
  const narrow = useNarrow();
  const n = accounts.length;
  const front = accounts[at];
  const cards = useMemo(() => accounts.map((a, i) => cardOf(a, i === at)), [accounts, at]);
  if (!front) return null;
  const total = accounts.reduce((t, a) => t + (unread(a) ? 0 : a.totalUsd), 0);
  return (
    <div className="acctDeck">
      <CardFan cards={cards} index={at} onIndex={go} flipped={flipped} onFlip={flip} compact={narrow} />
      <div className="acctDeckCtl">
        <button type="button" className="key icon sm" aria-label="Previous account" disabled={n < 2} onClick={() => go((at - 1 + n) % n)}>
          <ChevronLeft size={18} aria-hidden />
        </button>
        {n <= 8 ? <DeckDots count={n} index={at} /> : <span className="acctDeckCount" aria-hidden>{`${at + 1} / ${n}`}</span>}
        <span className="acctDeckRight">
          <button type="button" className="key sm" aria-pressed={flipped} title="Show the address and its QR code" onClick={flip}>
            <RefreshCw size={15} aria-hidden /> Flip
          </button>
          <button type="button" className="key icon sm" aria-label="Next account" disabled={n < 2} onClick={() => go((at + 1) % n)}>
            <ChevronRight size={18} aria-hidden />
          </button>
        </span>
      </div>
      {/* What the deck shows, for screen readers (the deck itself is drawn only). */}
      <p className="srOnly" aria-live="polite">
        {`Card ${at + 1} of ${n}: ${front.label}${flipped ? ", turned over to its address" : ""}`}
      </p>
      <p className="acctDeckSum">
        <span>
          {n} {n === 1 ? "account" : "accounts"}
        </span>
        <b>{mask(hidden, usd(total))}</b>
      </p>
    </div>
  );
}

// ------------------------------------------------------------------ the page

export default function AccountsPage({
  request,
  changed,
  refresh,
  back,
}: {
  request: AccountsRequest | null;
  changed(): void;
  refresh: number;
  /** Set when an app sent the user here (request.from): takes them back to it. */
  back?: () => void;
  /** Reserved: a public send from an account (SendPage doesn't send from accounts yet). */
  selectForSend?(index: number): void;
  openSend?(): void;
}) {
  const { accounts, loading, error, recovering, reload } = useAccountList({ read: true });
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [form, setForm] = useState<FormSpec | null>(null);
  const [creating, setCreating] = useState<{ name: string } | null>(null);
  const [notice, setNotice] = useState<{ index: number; text: string } | null>(null);
  const [privateBalances, setPrivate] = useState<Balance[] | null>(() => cachedBalances({ kind: "main", address: "0x" }) ?? null);
  const [sitesOpen, setSitesOpen] = useState(false);
  /** The account in front of the deck (its index), and whether it is turned over. */
  const [front, setFront] = useState<number | null>(null);
  const [flipped, setFlipped] = useState(false);
  const show = (index: number) => {
    setFront(index);
    setFlipped(false);
  };
  useSyncExternalStore(subscribeBatches, () => batchVersion, () => 0);
  const [now, setNow] = useState(() => Date.now());
  const [openedAt] = useState(() => Date.now());
  const from = request?.from;
  const backTo = from && back ? { appName: from.appName, go: back } : undefined;

  // The private balance, for the add-funds form (Max and the checks): the last one read at once, then read again.
  const readPrivate = (): Promise<void> =>
    getSnap()
      .then((s) => s.balances.private())
      .then(setPrivate, () => undefined);
  useEffect(() => void readPrivate(), [refresh]);

  // Live, the accounts in the local records at once, with no network (their last cached balances, or "Reading…"),
  // merged into whatever is listed already, then each newly listed one read on its own (accountStore takeRecords).
  // After a restore the store adds each account the recovery scan finds the moment it is recorded, and `recovering`
  // says "Still finding your accounts…" while the scan's first pass runs.
  useEffect(() => {
    let live = true;
    void (async () => {
      const q = await quickList().catch(() => null);
      if (!q) return; // demo mode, or a core without it: the list is read as before (useAccountList)
      const records = await q.all?.().catch(() => undefined);
      if (live && records) takeRecords(records, (await getSnap()).keys.address());
    })().catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  // What the page was opened for (an app's "Add funds", Home's account row, "Create account").
  const handled = useRef<AccountsRequest | null>(null);
  useEffect(() => {
    if (!request || handled.current === request) return;
    if (request.create) {
      handled.current = request;
      setCreating({ name: request.create.name ?? "" });
      return;
    }
    if (request.account === undefined) {
      handled.current = request;
      return;
    }
    if (!accounts) return; // once the list is in
    handled.current = request;
    const index = request.account;
    const target = accounts.find((a) => a.index === index);
    if (!target) return;
    if (isSiteAccount(target)) setSitesOpen(true);
    else show(index);
    setExpanded((s) => new Set([...s, index]));
    if (request.fund?.length) setForm({ index, kind: "fund", rows: request.fund.map((f) => newRow(f.asset, f.amount ?? "")) });
    else if (request.moveBack) setForm({ index, kind: "return", rows: [] });
    requestAnimationFrame(() => document.getElementById(`account-${index}`)?.scrollIntoView({ block: "start", behavior: "smooth" }));
  }, [request, accounts]);

  // Transfers started before a reload.
  useEffect(() => {
    void rebuildBatches().catch(() => undefined);
  }, [refresh]);

  // Follow the open transfers while the page is open (pollRelay is shared with the wallet-wide watcher).
  const open = batches.filter((b) => !b.sending && batchOpen(b));
  const following = open.length > 0;
  useEffect(() => {
    if (!following) return;
    let statuses: (RelayStatus | undefined)[] = [];
    const patchLine = (key: string, id: string, patch: Partial<Line>) =>
      patchBatch(key, (x) => ({ ...x, lines: x.lines.map((y) => (y.ticket?.id === id ? { ...y, ...patch } : y)) }));
    const tick = async () => {
      // Every open line at once: their public reads then share one batched request (an account's reads stay on
      // their own, unbatched requests in the core).
      const found: RelayStatus[] = [];
      const work: Promise<void>[] = [];
      for (const b of batches) {
        if (b.sending) continue;
        for (const l of b.lines) {
          if (!l.ticket || l.error || finalState(l.status)) continue;
          const id = l.ticket.id;
          work.push(
            pollRelay(l.ticket).then(
              async (s) => {
                found.push(s);
                // At the account: "Arriving…" until its holdings have been read again, then "Arrived".
                const arriving = s.state === "done" && b.direction === "to-sub-wallet";
                patchLine(b.key, id, { status: s, arriving: arriving || undefined });
                if (!arriving) return;
                await refreshAccount(b.index).catch(() => undefined);
                patchLine(b.key, id, { arriving: undefined });
              },
              () => undefined,
            ),
          );
        }
      }
      await Promise.all(work);
      statuses = found;
      // A batch that has just finished: the balances moved. It shows as arrived once they have been read again.
      for (const b of batches) {
        if (b.sending || b.settling || b.settled || batchOpen(b)) continue;
        patchBatch(b.key, (x) => ({ ...x, settling: true }));
        void Promise.all([refreshAccount(b.index).catch(() => undefined), b.direction === "to-main" ? readPrivate() : undefined]).then(() => {
          patchBatch(b.key, (x) => ({ ...x, settled: true }));
          void loadPlan(b.index);
          changed();
        });
      }
    };
    const stop = startPoll(tick, () => (live() ? nextRelayCheck(statuses, 5_000) : 2_000), { immediate: true });
    return stop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [following]);
  // The clock behind "min so far" and the random wait's seconds, while anything is under way.
  const ticking = batches.some(batchOpen);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [ticking]);

  const toggle = (index: number) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  const duplicate = (name: string, index: number) => !!accounts?.some((a) => a.index !== index && a.label.trim().toLowerCase() === name.toLowerCase());

  const list = accounts ?? [];
  // Accounts made for websites go under "Site accounts", at the bottom (and not in the deck).
  const mine = list.filter((a) => !isSiteAccount(a));
  const sites = list.filter(isSiteAccount);
  const at = Math.max(0, mine.findIndex((a) => a.index === front));
  const frontIndex = mine[at]?.index;
  const row = (a: AccountView) => (
    <AccountRow
      key={a.index}
      account={a}
      expanded={expanded.has(a.index)}
      selected={a.index === frontIndex && mine.length > 1}
      toggle={() => {
        // Opening a row brings its card to the front of the deck.
        if (!isSiteAccount(a) && !expanded.has(a.index)) show(a.index);
        toggle(a.index);
      }}
      form={form?.index === a.index ? form : null}
      setForm={setForm}
      privateBalances={privateBalances}
      batches={batches.filter((b) => b.index === a.index)}
      now={now}
      back={backTo}
      changed={changed}
      notice={notice?.index === a.index ? notice.text : ""}
      clearNotice={() => setNotice(null)}
      duplicate={duplicate}
      openedAt={openedAt}
    />
  );
  return (
    <div className="dkPage acctPage">
      <div className="acctPageHead">
        <h1 className="dkTitle">Accounts</h1>
        {!creating && (
          <button type="button" className="key primary acctCreateButton" onClick={() => setCreating({ name: "" })}>
            <Plus size={18} aria-hidden /> Create account
          </button>
        )}
      </div>
      {/* The short version, with the limit that matters on testnet; the rest is one tap away. */}
      <div className="acctIntro">
        <p>
          Separate addresses for using apps, funded privately through the relay.{ON_TESTNET && " On testnet an account can still be linked to you."}
        </p>
        <Explain summary="What stays private, and its limits">
          <p>Add funds from your private balance through the relay: the chain shows no direct transfer from you.</p>
          {ON_TESTNET && <p>On testnet few people use the relay, so an account can still be linked to you.</p>}
          <p>Using one account in several apps links that activity together.</p>
        </Explain>
      </div>

      {creating && (
        <CreateForm
          initial={creating.name}
          existing={list}
          cancel={() => setCreating(null)}
          created={(a) => {
            setCreating(null);
            show(a.index);
            setExpanded((s) => new Set([...s, a.index]));
            setForm({ index: a.index, kind: "fund", rows: [] });
            setNotice({ index: a.index, text: `Created ${a.label}. Add funds to start using it.` });
            changed();
            requestAnimationFrame(() => document.getElementById(`account-${a.index}`)?.scrollIntoView({ block: "start", behavior: "smooth" }));
          }}
        />
      )}

      {recovering && list.length > 0 && (
        <p className="acctMuted acctRecovering" role="status">
          Still finding your accounts… Ones found so far are below; more can appear.
        </p>
      )}

      {recovering && list.length === 0 ? (
        <div className="acctPanel acctMuted acctRecovering" role="status" aria-busy="true">
          <Hops /> Still finding your accounts… They appear here as your recovery phrase turns them up.
        </div>
      ) : error && !accounts ? (
        <div className="acctPanel acctListError" role="alert">
          <span>Couldn&apos;t read your accounts.</span>
          <button type="button" className="key sm" onClick={() => void reload()}>
            Try again
          </button>
        </div>
      ) : !accounts ? (
        <div className="acctPanel acctMuted" aria-busy="true">
          {loading ? "Reading your accounts…" : "Loading…"}
        </div>
      ) : list.length === 0 ? (
        !creating && (
          <section className="acctPanel acctEmpty">
            <div className="acctEmptyCard" aria-hidden>
              <CardObject name="Your first account" app="Funded through the relay" value="$0.00" address="0x····…····" color="sky" hidden={false} />
            </div>
            <div className="acctEmptyText">
              <h2>No accounts yet</h2>
              <p>Create an account, add funds to it, then pick it in any app.</p>
              <button type="button" className="key primary lg" onClick={() => setCreating({ name: "" })}>
                <Plus size={18} aria-hidden /> Create your first account
              </button>
            </div>
          </section>
        )
      ) : (
        <div className={`acctMain${mine.length ? " withDeck" : ""}`}>
          {mine.length > 0 && (
            <div className="acctDeckCol">
              <AccountDeck
                accounts={mine}
                at={at}
                flipped={flipped}
                go={(i) => show(mine[i]!.index)}
                flip={() => setFlipped((f) => !f)}
              />
              <InfoRow icon={<Route />} tone="lilac" className="acctRelayNote">
                <b>Funded through the relay.</b> The chain shows no direct transfer from your main account.
              </InfoRow>
            </div>
          )}
          <div className="acctListCol">
            {mine.length > 0 && (
              <ul className="acctList" aria-label="Your accounts">
                {mine.map(row)}
              </ul>
            )}
            {sites.length > 0 && (
              <details className="acctSites" open={sitesOpen} onToggle={(e) => setSitesOpen(e.currentTarget.open)}>
                <summary>
                  Site accounts ({sites.length}) <ChevronDown size={16} aria-hidden />
                </summary>
                <p className="acctMuted">Made when a website connected: each site sees only its own account.</p>
                <ul className="acctList" aria-label="Site accounts">
                  {sites.map(row)}
                </ul>
              </details>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
