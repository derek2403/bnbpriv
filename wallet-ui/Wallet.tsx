"use client";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import TestTokens from "./TestTokens";
import { useProtectionWatcher } from "./protection";
import { useRelayWatcher } from "./relayWatcher";
import { pollEvery, startPoll, startupBegin, startupOpen, useAfterBalance } from "./apps/pacing";
import { quickList, type QuickWallet } from "./apps/fastOpen";
import { noteMainRefresh } from "./accountStore";
import Dialog from "./Dialog";
import NetworkBanner from "./NetworkBanner";
import ConnectRequests from "./connect/ConnectRequests";
import { WalletConnectRequests } from "./walletconnect/WalletConnect";
import ConfirmSheet from "./ConfirmSheet";
import { ToastHost } from "./Surfaces";

import { onOpenTestTokens } from "./accountsNav";
import { accounts as samples, holdings, tokens, usd, type Account } from "./data";
import { lastPublicHoldings, PUBLIC_ROW } from "./publicBalances";
import { coreMode, emptyMainAccount, getFreshness, lastKnownAccounts, loadAccounts, resetFreshness, sourceOf } from "./snap";

/** The asset named `name` as held publicly at `main` (the main account's address), as Home last read it. */
function publicAsset(name: string, main: string) {
  const t = tokens.find((x) => x.name === name);
  const h = t && lastPublicHoldings(main).find((p) => p.symbol === t.symbol);
  return t && h ? { ...t, value: h.value, amount: Number(h.amount.toFixed(8)) } : undefined;
}

/** Demo mode's Buy: what buying will be, and what testnet has instead (live opens the faucet itself, TestTokens). */
const BUY_DEMO =
  "Buying with a card or bank transfer comes with mainnet. On BNB testnet, Get test tokens sends you a little tBNB for gas and puts test USDC, NVDA and TSLA straight into your private balance.";

import Desktop from "./Desktop";
import WalletGate from "./Onboarding";

/** Wide screens get the split layout: the wallet on the left, the apps workspace on the right. */
const wideQuery = "(min-width: 1100px)";
function useWide() {
  return useSyncExternalStore(
    (update) => {
      const m = window.matchMedia(wideQuery);
      m.addEventListener("change", update);
      return () => m.removeEventListener("change", update);
    },
    () => window.matchMedia(wideQuery).matches,
    () => false,
  );
}


const starKey = "snap-starred-tokens";
function subscribeStars(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(starKey, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(starKey, update);
  };
}
let sessionStars: string | undefined;
function readStars() {
  if (sessionStars !== undefined) return sessionStars;
  try {
    return localStorage.getItem(starKey) ?? "";
  } catch {
    return "";
  }
}
function useTokenStars() {
  const saved = useSyncExternalStore(subscribeStars, readStars, () => "");
  const starred = new Set(saved.split(",").filter(Boolean));
  function toggleStar(symbol: string) {
    const next = new Set(starred);
    if (next.has(symbol)) next.delete(symbol);
    else next.add(symbol);
    const value = [...next].join(",");
    try {
      localStorage.setItem(starKey, value);
      sessionStars = undefined;
    } catch {
      sessionStars = value;
    }
    window.dispatchEvent(new Event(starKey));
  }
  return { starred, toggleStar };
}

/**
 * Liquidation protection, alerts and the relay-transfer watcher: they run while the wallet is unlocked (this unmounts
 * on lock), started once the first balance read has answered, so their reads don't compete with it.
 */
function Watchers({ arrived }: { arrived: () => void }) {
  useProtectionWatcher();
  useRelayWatcher(arrived);
  return null;
}

/** Home's balance refresh while the wallet is in view (actions in the app reload at once through `changed`). */
const REFRESH_MS = 60_000;
/** After a transfer arrives: the second balance read, in case the first node to answer was a block behind. */
const ARRIVED_AGAIN_MS = 4_000;

function WalletApp() {
  // Live, the first balance read goes out before anything else (apps/pacing.ts): set before any screen renders.
  useState(() => startupBegin(coreMode() === "live"));
  const watching = useAfterBalance(1_000);
  const { starred, toggleStar } = useTokenStars();
  const wide = useWide();
  // Accounts from the wallet core: the main account and its sub-wallets. Until it answers, demo mode shows samples
  // and live mode shows an empty main account, so no made-up balance ever flashes up.
  const [accounts, setAccounts] = useState(() =>
    coreMode() === "demo" ? samples : [{ name: "Main account", address: "", values: samples[0]!.values.map(() => 0) }],
  );
  // One read at a time: through the mixnet the first one can take a minute, and the 45 s refresh (or a "changed"
  // after a send) must not start a second decryption beside it; a call meanwhile reads once more after it.
  const alive = useRef(true);
  const flight = useRef<{ p: Promise<void>; again: boolean; full: boolean } | null>(null);
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const arrivedAgain = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The sub-wallets as last listed live: the balances last known on this device never replace them. */
  const liveSubs = useRef<Account[] | null>(null);
  // Live: the sub-wallets in the local records (no chain read), so Profile lists them before their balances are read.
  const [records, setRecords] = useState<QuickWallet[]>([]);
  const readRecords = () =>
    void quickList()
      .then((q) => q?.all?.())
      .then((list) => list && alive.current && setRecords(list))
      .catch(() => undefined);
  /**
   * Reads the main account (and, unless `accounts: "skip"`, the accounts' list). The periodic refresh skips the
   * accounts: they refresh on their own jittered timer (accountStore.ts), never in the same moment as the main
   * account's read, so the two can't be tied together by timing.
   */
  function reload(opts?: { accounts?: "skip" }): Promise<void> {
    if (flight.current) {
      // A full read asked while a main-only one runs: the one after it reads the accounts too.
      if (!opts?.accounts) flight.current.full = true;
      flight.current.again = true;
      return flight.current.p;
    }
    const f = { p: Promise.resolve(), again: false, full: false };
    flight.current = f;
    noteMainRefresh();
    // Live, the sub-wallets show as soon as their list answers, beside the main account as it is now (last known, or
    // still empty), rather than after the main account's private balance has decrypted.
    const subsFirst = (subs: Account[]) => {
      if (!alive.current) return;
      liveSubs.current = subs;
      setAccounts((prev) => [prev[0]!, ...subs]);
    };
    f.p = loadAccounts(subsFirst, opts?.accounts === "skip" ? { accounts: "skip" } : undefined)
      .then(
        (a) => void (alive.current && setAccounts(a)),
        // Live, a first load can fail while the mixnet tunnel is still coming up: try again shortly instead of giving up.
        () => {
          if (!alive.current) return;
          clearTimeout(retry.current);
          retry.current = setTimeout(() => void reload(), 15_000);
        },
      )
      .finally(() => {
        flight.current = null;
        // The first read answered (or failed): the reads Home held back may start.
        startupOpen();
        if (alive.current) readRecords();
        if (f.again && alive.current) void reload(f.full || !opts?.accounts ? undefined : opts);
      });
    return f.p;
  }
  useEffect(() => {
    alive.current = true;
    if (coreMode() === "live") {
      // A newly opened wallet: its real address at once, then the balances last read on this device (marked as
      // updating on Home), then the live read. Each only replaces what came before it, never a newer read.
      resetFreshness();
      void emptyMainAccount().then((a) => void (alive.current && getFreshness().state === "none" && setAccounts([a[0]!, ...(liveSubs.current ?? [])])), () => {});
      liveSubs.current = null;
      void lastKnownAccounts().then(
        (a) => void (a && alive.current && getFreshness().state === "last-known" && setAccounts(liveSubs.current ? [a[0]!, ...liveSubs.current] : a)),
        () => {},
      );
    }
    void reload();
    if (coreMode() !== "live")
      return () => {
        alive.current = false;
      };
    readRecords();
    // A restore's recovery scan finds the old sub-wallets in the background: list them as soon as it has, rather
    // than at the next refresh.
    void quickList()
      .then((q) => q?.untilRecovered?.())
      .then((found) => {
        if (!found || !alive.current) return;
        readRecords();
        void reload();
      })
      .catch(() => undefined);
    // Live balances change on their own (incoming payments, settled swaps): refresh while the wallet is in view, never
    // while a read still runs (startPoll skips that tick) or while the page is hidden.
    // The main account only: the accounts refresh on their own jittered timer (accountStore.ts).
    const stop = startPoll(() => (flight.current ? undefined : reload({ accounts: "skip" })), pollEvery(REFRESH_MS), { immediate: false });
    return () => {
      alive.current = false;
      stop();
      clearTimeout(retry.current);
      clearTimeout(arrivedAgain.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [active, setActive] = useState(0);
  // Home's dialogs: Buy (live: Get test tokens) and an asset's details (Holdings opens it by the asset's name).
  const [modal, open] = useState("");
  // "Get test tokens" asked from elsewhere (a fee nothing can pay): Home's faucet dialog.
  useEffect(() => onOpenTestTokens(() => open("Buy")), []);
  // A list read later can be shorter than the one shown before it (the last known one): fall back to the main account.
  const shown = active < accounts.length ? active : 0;
  const account = accounts[shown]!;
  // A public row of the main account (Holdings: "USD Coin · Public") shows its public amount, not the private one.
  const publicName = modal.endsWith(PUBLIC_ROW) ? modal.slice(0, -PUBLIC_ROW.length) : "";
  const asset = publicName ? publicAsset(publicName, sourceOf(account)?.address ?? "") : holdings(account).find((a) => a.name === modal);
  const live = coreMode() === "live";
  // Live, every asset is a token on BNB Smart Chain testnet; the main account's figures are its private balance.
  const assetWhere = publicName
    ? `${live ? "BNB Smart Chain testnet" : asset?.network} · Public, at your main address`
    : !live
      ? asset?.network
      : sourceOf(account)?.kind === "sub-wallet"
        ? "BNB Smart Chain testnet · Public, at this account"
        : "BNB Smart Chain testnet · Private balance";
  const dialogs = (
    <>
      {modal && (
        <Dialog key={modal} title={modal === "Buy" && live ? "Get test tokens" : modal} close={() => open("")}>
          {modal === "Buy" && (live ? <TestTokens done={() => void reload()} close={() => open("")} /> : <p>{BUY_DEMO}</p>)}
          {asset && (
            <>
              <p>{assetWhere}</p>
              <h2>
                {asset.group === "Positions"
                  ? "Collateral"
                  : asset.amount + " " + asset.symbol}{" "}
                · {usd(asset.value)}
              </h2>
            </>
          )}
        </Dialog>
      )}
    </>
  );
  // A transfer arrived (a move back to the private balance, a payment, funds at an account): read the balances now,
  // and once more a few seconds later, since the node that answers first can be a block behind.
  const arrived = () => {
    void reload();
    clearTimeout(arrivedAgain.current);
    arrivedAgain.current = setTimeout(() => void (alive.current && reload()), ARRIVED_AGAIN_MS);
  };
  return (
    <>
      {watching && <Watchers arrived={arrived} />}
      <Desktop
        layout={wide ? "wide" : "narrow"}
        accounts={accounts}
        records={records}
        active={shown}
        select={setActive}
        starred={starred}
        toggleStar={toggleStar}
        open={open}
        changed={reload}
      />
      {dialogs}
      <NetworkBanner />
      <ConnectRequests />
      <WalletConnectRequests changed={reload} />
      {/* The core asks here before every transaction or signature (snap.ts registers it as the confirm hook). */}
      <ConfirmSheet />
      {/* toast("Address copied"): one host for the whole wallet, above the phone's floating tab bar. */}
      <ToastHost raised={!wide} />
    </>
  );
}

/** The wallet, behind the way in: create, restore or unlock first. */
export default function Wallet() {
  return (
    <WalletGate>
      <WalletApp />
    </WalletGate>
  );
}
