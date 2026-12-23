"use client";
// An in-app platform (snap.protocols): a public protocol on BNB Chain, used right here from one of the user's
// accounts, or from the main account in public. The account picker at the top (AccountPicker.tsx) says which; the
// platform's panel (apps/protocols/<Name>Panel.tsx) then acts for it.
//
// Accounts are made and funded on the Accounts page only: nothing here creates one, tops one up or asks how to use
// the app. When the chosen account lacks a token for an action, the panel says so with "Add funds", which opens the
// Accounts page's fund form for it (shared.tsx NeedFunds).
//
// Balances: ONE shared read per account (accountStore.ts). The active account refreshes about every 20 s while the
// page is visible, and right after the panel's own transactions (applyDeltas from the receipt, else a re-read).
import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState, type ComponentType, type LazyExoticComponent, type ReactNode } from "react";
import { CircleAlert, LoaderCircle, RefreshCw, WalletCards } from "lucide-react";
import { MAIN_ACCOUNT, type ProtocolKey, type ProtocolMeta, type SubWallet } from "@snap/utils/mock";

import AccountPicker, { readMainWallet, useAppAccount, useMainWallet } from "../AccountPicker";
import { openAccounts } from "../accountsNav";
import { loadPlan, refreshAccount, useAccount, useAccountList, useFeePlan } from "../accountStore";
import LoadingNote from "../LoadingNote";
import { reloadToReconnect } from "../nym/tunnel";
import { useHideBalances } from "../privacy";
import { coreMode, getSnap, routeVia } from "../snap";
import { errorText } from "../errors";
import type { AppViewProps } from "./catalog";
import { prefetchApp } from "./fastOpen";
import { Loading, PanelAccount, recentlyApplied, type PanelProps } from "./protocols/shared";

/** Each integrated protocol's panel, loaded only when it opens. */
const PANELS: Record<ProtocolKey, LazyExoticComponent<ComponentType<PanelProps>>> = {
  pancakeswap: lazy(() => import("./protocols/PancakeSwapPanel")),
  aster: lazy(() => import("./protocols/AsterPanel")),
  venus: lazy(() => import("./protocols/VenusPanel")),
  predictfun: lazy(() => import("./protocols/PredictFunPanel")),
  flap: lazy(() => import("./protocols/FlapPanel")),
};

/** Keeps a panel's failure inside it: the picker and the rest of the wallet stay usable. */
class PanelBoundary extends Component<{ children: ReactNode; name: string }, { error: string | null }> {
  override state = { error: null as string | null };
  static getDerivedStateFromError(e: unknown) {
    return { error: errorText(e, "Something went wrong") };
  }
  override render() {
    if (this.state.error)
      return (
        <div className="prError" role="alert">
          <CircleAlert size={15} /> {this.props.name} couldn&apos;t load here ({this.state.error}). Your funds are where they were.
        </div>
      );
    return this.props.children;
  }
}

/** After an action in a platform: Home's platform positions read again instead of showing the kept read. */
const platformsChanged = () => void getSnap().then((s) => s.portfolio.refreshPlatforms?.(), () => undefined);

export default function ProtocolApp({ app, changed }: AppViewProps) {
  const { hidden } = useHideBalances();
  // The platform's metadata (its tab label, notes): undefined while it loads, null for an app not inside SNAP!.
  const [meta, setMeta] = useState<ProtocolMeta | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    setMeta(undefined);
    void getSnap().then((snap) => {
      if (live) setMeta(snap.protocols?.has(app.id) ? snap.protocols.get(app.id).meta : null);
    });
    return () => {
      live = false;
    };
  }, [app.id]);
  // The app's code and its saved reads start loading now if the gallery hasn't already (fastOpen.ts).
  useEffect(() => {
    prefetchApp(app.id);
  }, [app.id]);

  const { accounts, error: listError, reload: reloadList } = useAccountList();
  const choice = useAppAccount(app.id, accounts);
  const index = choice.index;
  const isMain = index === MAIN_ACCOUNT;
  // Only the active account polls (about every 20 s, paused while hidden); everyone shares its value.
  const { account, updating, error: readError, refresh } = useAccount(index !== null && index >= 0 ? index : null, { poll: true });
  const mainWallet = useMainWallet(isMain);
  // How the account pays its network fees (gas.ts gasCoveredFor): the panels keep no BNB back when it is sponsored.
  useFeePlan(index !== null && index >= 0 ? index : null);
  const [mainError, setMainError] = useState("");
  const loadMain = useCallback(async () => {
    try {
      await readMainWallet();
      setMainError("");
    } catch (e) {
      setMainError(errorText(e));
    }
  }, []);
  useEffect(() => {
    if (isMain) void loadMain();
  }, [isMain, loadMain]);

  const changedRef = useRef(changed);
  changedRef.current = changed;
  const indexRef = useRef(index);
  indexRef.current = index;
  /**
   * After the panel's own confirmed action: the account's balances at once (the panel applied what moved from the
   * receipt, or this reads it now), Home's platform positions, and the wallet on the left.
   */
  const afterAction = useCallback(() => {
    const i = indexRef.current;
    if (i === MAIN_ACCOUNT) void loadMain();
    else if (i !== null && !recentlyApplied(i)) void refreshAccount(i).catch(() => undefined);
    // The fee came out of the account's USDC or WBNB: how it pays the next one may have changed.
    if (i !== null && i >= 0) setTimeout(() => void loadPlan(i), 3_500);
    platformsChanged();
    changedRef.current();
  }, [loadMain]);

  const wallet: SubWallet | null = isMain ? mainWallet : account;
  const Panel = meta ? PANELS[meta.id] : null;

  return (
    <div className="pr">
      <AccountPicker appId={app.id} appName={app.name} value={index} onChange={choice.set} hidden={hidden} />

      {!isMain && index !== null && (updating || readError || account?.balancesError) && (
        <p className={`apStatus ${readError || account?.balancesError ? "failed" : ""}`} role="status">
          {readError || account?.balancesError ? (
            <>
              <CircleAlert size={13} aria-hidden /> Couldn&apos;t refresh ·{" "}
              <button type="button" className="prLink" onClick={() => void refresh()}>
                Try again
              </button>
            </>
          ) : (
            <>
              <LoaderCircle size={12} className="prSpin" aria-hidden /> Updating…
            </>
          )}
        </p>
      )}
      {listError && accounts === null && (
        <div className="prError" role="alert">
          <CircleAlert size={15} /> Couldn&apos;t read your accounts.
          <button type="button" className="prGhost" onClick={() => void reloadList()}>
            <RefreshCw size={14} /> Try again
          </button>
        </div>
      )}
      {isMain && mainError && (
        <div className="prError" role="alert">
          <CircleAlert size={15} /> {mainError}
          <button type="button" className="prGhost" onClick={() => void loadMain()}>
            <RefreshCw size={14} /> Try again
          </button>
        </div>
      )}

      {meta === null ? (
        <div className="prEmpty column">
          <span>{app.name} isn&apos;t used inside SNAP! yet. Your accounts are on the Accounts page.</span>
          <button type="button" className="prGhost" onClick={() => openAccounts({ from: { appId: app.id, appName: app.name } })}>
            <WalletCards size={15} /> Open Accounts
          </button>
        </div>
      ) : !choice.ready || meta === undefined ? (
        <Loading text={`Loading ${app.name}…`} />
      ) : index === null ? (
        <p className="apEmpty">Pick an account above to use {app.name}. You add funds to an account on the Accounts page, then pick it in any app.</p>
      ) : !wallet ? (
        isMain ? (
          mainError ? null : (
            <LoadingNote
              step="custom"
              title="Reading your main account's public balances…"
              hint={routeVia("main") === "nym" ? "Read through the mixnet, so the server doesn't see your IP address." : undefined}
              live={coreMode() === "live"}
              onRetry={reloadToReconnect}
            />
          )
        ) : (
          <Loading text={`Reading ${app.name}…`} />
        )
      ) : (
        Panel && (
          <section className="ppHost" aria-label={`${app.name} in SNAP!`}>
            <PanelBoundary key={`${app.id}:${index}`} name={app.name}>
              <Suspense fallback={<Loading text={`Loading ${app.name}…`} />}>
                <PanelAccount.Provider value={{ index, appId: app.id, appName: app.name }}>
                  <Panel subWallet={index} wallet={wallet} mode={isMain ? "main" : "private"} app={app} hidden={hidden} changed={afterAction} />
                </PanelAccount.Provider>
              </Suspense>
            </PanelBoundary>
          </section>
        )
      )}
    </div>
  );
}
