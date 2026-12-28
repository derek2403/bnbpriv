"use client";
// The account picker at the top of every in-app platform, like MetaMask's: the user picks which of their accounts
// (or the main account, in public) the platform sees. The choice is remembered per app on this device. Apps never
// create or fund accounts themselves: "Create account" and "Manage accounts" open the Accounts page.
//
// Balances come from the one shared store (accountStore.ts): the list for the menu, the active account polled by
// ProtocolApp. The main account's public balances are read here (readMainWallet), once, and again after an action.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Check, ChevronDown, Eye, LoaderCircle, Plus, Settings2, ShieldCheck } from "lucide-react";
import { ASSETS, MAIN_ACCOUNT, formatAmount, type Protocol, type SubWallet } from "@snap/utils/mock";

import { openAccounts } from "./accountsNav";
import { useAccount, useAccountList, type AccountView } from "./accountStore";
import { apps } from "./apps/catalog";
import { usd } from "./data";
import { AppImage, hasAppImage } from "./Icons";
import { cardColor, MiniCard, type CardColor } from "./Objects";
import { mask } from "./privacy";
import { getSnap } from "./snap";
import ViaNym from "./ViaNym";

export interface AccountPickerProps {
  appId: string;
  appName: string;
  /** MAIN_ACCOUNT (-1) or an account index; null: nothing chosen yet. */
  value: number | null;
  onChange(index: number): void;
  hidden: boolean;
}

const short = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
/** An app's name from its id ("pancakeswap" → "PancakeSwap"). */
export const appNameOf = (id: string) => apps.find((a) => a.id === id)?.name ?? id;
/** Every app an account was used in: `apps`, else its legacy tag. */
export const appsOf = (w: Pick<SubWallet, "apps" | "protocol">): Protocol[] => {
  const list = [...(w.apps ?? [])];
  if (w.protocol && w.protocol !== "other" && !list.includes(w.protocol)) list.unshift(w.protocol);
  return list.filter((p) => p !== "other");
};
/** "Used in PancakeSwap, Aster": the apps an account acted in (its legacy app first); "" when none. */
export const usedInText = (w: Pick<SubWallet, "apps" | "protocol">) => {
  const ids = appsOf(w);
  return ids.length ? `Used in ${ids.map(appNameOf).join(", ")}` : "";
};
/** "A", "A and B", "A, B and C". */
export const listText = (items: string[]) => (items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);
/** An account made for a website (connect sheet): listed under "Site accounts", never picked by default. */
export const isSiteAccount = (w: Pick<SubWallet, "protocol">) => w.protocol === "other";
/**
 * An account's card colour (Objects.tsx): berry is the main account (MAIN_ACCOUNT, -1); every account keeps its own
 * colour by its index, so it is the same card on the Accounts page, in its settings and in this picker.
 */
export const accountColor = (index: number): CardColor => (index < 0 ? "berry" : cardColor(index + 1));
/** The logo of the first app an account was used in (`size` px, round), or undefined: the card draws its letter. */
export function accountLogo(w: Pick<SubWallet, "apps" | "protocol" | "label">, size: number): ReactNode {
  const id = appsOf(w).find(hasAppImage);
  return id ? <AppImage id={id} name={w.label} size={size} /> : undefined;
}
/** An account as a 40 x 28 card, in place of a letter avatar (decorative). */
export function AccountMini({ account }: { account: Pick<SubWallet, "apps" | "protocol" | "label" | "index"> }) {
  return <MiniCard color={accountColor(account.index)} logo={accountLogo(account, 16)} letter={(account.label[0] ?? "?").toUpperCase()} />;
}
const totalOf = (w: Pick<SubWallet, "balances" | "totalUsd">) => w.totalUsd ?? w.balances.reduce((t, b) => t + (b.usd ?? 0), 0);

// ------------------------------------------------------------------ the remembered choice

const appKey = (main: string, appId: string) => `snap-account-app:${main.toLowerCase()}:${appId}`;
const lastKey = (main: string) => `snap-account-last:${main.toLowerCase()}`;
/** Before accounts: "main" here meant the app was used from the main account (ProtocolApp's old choice). */
const legacyModeKey = (main: string, appId: string) => `snap-account-app-mode:${main.toLowerCase()}:${appId}`;

function readChoice(key: string): number | null {
  try {
    const v = localStorage.getItem(key);
    if (v === "main") return MAIN_ACCOUNT;
    if (v !== null && /^\d+$/.test(v)) return Number(v);
  } catch {}
  return null;
}
function writeChoice(key: string, index: number) {
  try {
    localStorage.setItem(key, index === MAIN_ACCOUNT ? "main" : String(index));
  } catch {}
}
function legacyMain(main: string, appId: string) {
  try {
    return localStorage.getItem(legacyModeKey(main, appId)) === "main";
  } catch {
    return false;
  }
}

let mainAddress: string | null = null;
/** The unlocked wallet's main address (lowercase), once the core is up. */
function useMainAddress() {
  const [main, setMain] = useState<string | null>(mainAddress);
  useEffect(() => {
    let live = true;
    void getSnap().then((s) => {
      mainAddress = s.keys.address().toLowerCase();
      if (live) setMain(mainAddress);
    });
    return () => {
      live = false;
    };
  }, []);
  return main;
}

/**
 * The account remembered for an app on this device. With nothing stored: the old "main account" choice for the app,
 * else the oldest account used in it, else the last used, else the first, else null (never the public main account
 * without asking). `ready` once the choice is known (the list may still load when one is stored).
 */
export function useAppAccount(appId: string, accounts: AccountView[] | null): { index: number | null; set(index: number): void; ready: boolean } {
  const main = useMainAddress();
  // undefined: not read yet; null: nothing stored for this app.
  const [stored, setStored] = useState<number | null | undefined>(undefined);
  useEffect(() => {
    setStored(main ? readChoice(appKey(main, appId)) : undefined);
  }, [main, appId]);

  const index = useMemo(() => {
    if (!main || stored === undefined) return null;
    if (stored === MAIN_ACCOUNT) return MAIN_ACCOUNT;
    // A stored account is trusted while the list loads, and kept if it is still there.
    if (stored !== null && (!accounts || accounts.some((a) => a.index === stored))) return stored;
    if (legacyMain(main, appId)) return MAIN_ACCOUNT;
    if (!accounts) return null;
    // A site's own account is never the default: only the user's own accounts are.
    const own = accounts.filter((a) => !isSiteAccount(a));
    const oldest = [...own].sort((a, b) => a.createdAt - b.createdAt || a.index - b.index).find((a) => appsOf(a).includes(appId as Protocol));
    if (oldest) return oldest.index;
    const last = readChoice(lastKey(main));
    if (last !== null && last !== MAIN_ACCOUNT && own.some((a) => a.index === last)) return last;
    return own[0]?.index ?? null;
  }, [main, stored, accounts, appId]);

  const set = useCallback(
    (i: number) => {
      if (!main) return;
      writeChoice(appKey(main, appId), i);
      writeChoice(lastKey(main), i);
      setStored(i);
    },
    [main, appId],
  );
  const ready = !!main && stored !== undefined && (index !== null || accounts !== null);
  return { index, set, ready };
}

// ------------------------------------------------------------------ the main account as a panel's wallet

let mainShared: SubWallet | null = null;
let mainRead: Promise<SubWallet> | null = null;
const mainListeners = new Set<() => void>();

/**
 * Reads the main account's public balances now (one read at a time, shared) as a panel's "wallet": its address,
 * public tokens (BNB included, as accounts carry it) and BNB in wei as `gas`.
 */
export function readMainWallet(): Promise<SubWallet> {
  if (mainRead) return mainRead;
  mainRead = (async () => {
    const snap = await getSnap();
    const balances = await snap.balances.public();
    const bnb = balances.find((b) => b.asset === "BNB")?.amount ?? 0n;
    const wallet: SubWallet = {
      index: MAIN_ACCOUNT,
      address: snap.keys.address(),
      label: "Main account (public)",
      createdAt: 0,
      balances: balances.filter((b) => b.asset === "USDC" || b.amount > 0n),
      gas: bnb * 10n ** BigInt(18 - (ASSETS.BNB?.decimals ?? 6)),
      totalUsd: balances.reduce((t, b) => t + (b.usd ?? 0), 0),
      balancesAt: Date.now(),
    };
    mainShared = wallet;
    mainListeners.forEach((l) => l());
    return wallet;
  })().finally(() => {
    mainRead = null;
  });
  return mainRead;
}
/** The main account's public balances as last read (null until then); `read` starts a read if there is none yet. */
export function useMainWallet(read: boolean): SubWallet | null {
  const shared = useSyncExternalStore(
    (l) => {
      mainListeners.add(l);
      return () => mainListeners.delete(l);
    },
    () => mainShared,
    () => null,
  );
  const main = useMainAddress();
  // Only the unlocked wallet's: a read kept from another wallet opened on this page earlier never shows.
  const wallet = shared && main && shared.address.toLowerCase() === main ? shared : null;
  useEffect(() => {
    if (read && main && !wallet) void readMainWallet().catch(() => undefined);
  }, [read, main, wallet]);
  return wallet;
}

// ------------------------------------------------------------------ the picker

export default function AccountPicker({ appId, appName, value, onChange, hidden }: AccountPickerProps) {
  const { accounts, error, recovering, stale, reload } = useAccountList({ read: true });
  const { account } = useAccount(value !== null && value >= 0 ? value : null);
  const [open, setOpen] = useState(false);
  const [sitesOpen, setSitesOpen] = useState(false);
  const mustPick = value === null && accounts !== null;
  const shown = open || mustPick;
  const mainWallet = useMainWallet(shown || value === MAIN_ACCOUNT);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const from = { appId, appName };

  // Close on a press outside or Escape; arrows move through the options (as Dropdown).
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const items = [...(root.current?.querySelectorAll<HTMLButtonElement>(".apMenu button") ?? [])];
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", keys);
    list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"], button')?.focus();
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", keys);
    };
  }, [open]);

  const isMain = value === MAIN_ACCOUNT;
  const current: SubWallet | null = isMain ? mainWallet : (account ?? accounts?.find((a) => a.index === value) ?? null);
  const name = isMain ? "Main account (public)" : (current?.label ?? (value === null ? "Pick an account" : "Account"));
  const money = (w: SubWallet | null) => (w ? (w.balancesError && !w.balancesAt ? "Unavailable" : mask(hidden, usd(totalOf(w)))) : "…");
  const usdc = (w: SubWallet | null) => (w ? mask(hidden, `${formatAmount(w.balances.find((b) => b.asset === "USDC")?.amount ?? 0n, 6, 2)} USDC`) : "…");
  const pick = (i: number) => {
    onChange(i);
    setOpen(false);
  };

  // The user's own accounts first; accounts made for websites in their own group at the bottom, collapsed.
  const own = (accounts ?? []).filter((a) => !isSiteAccount(a));
  const sites = (accounts ?? []).filter(isSiteAccount);
  const siteChosen = sites.some((a) => a.index === value);
  const option = (a: AccountView) => (
    <button key={a.index} type="button" role="option" aria-selected={a.index === value} onClick={() => pick(a.index)}>
      <AccountMini account={a} />
      <span className="apOpt">
        <b>{a.label}</b>
        <small>
          {short(a.address)} · {a.pending ? "Reading…" : money(a)}
          {a.index === value && <ViaNym compact />}
        </small>
      </span>
      {a.index === value && <Check size={16} className="apCheck" aria-hidden />}
    </button>
  );

  // Who sees what, in plain words, under the bar.
  const others = current && !isMain ? appsOf(current).filter((p) => p !== appId).map(appNameOf) : [];
  const hint =
    value === null ? null : isMain ? (
      <>
        <Eye size={13} aria-hidden /> {appName} and anyone reading the chain see your main address and what you do here.
      </>
    ) : (
      <>
        <ShieldCheck size={13} aria-hidden /> {appName} sees {name}&apos;s address, not who you are.
        {others.length > 0 && ` ${name} is also used in ${listText(others)}: that activity is linked.`}
      </>
    );

  return (
    <div className={`apPicker ${isMain ? "public" : ""}`} ref={root}>
      <button
        type="button"
        className="apBar"
        aria-label={`Account for ${appName}: ${name}`}
        aria-haspopup="listbox"
        aria-expanded={shown}
        onClick={() => setOpen((o) => !o)}
        disabled={mustPick}
      >
        {isMain || !current ? (
          <span className={`apAvatar${isMain ? " public" : ""}`} aria-hidden>
            {isMain ? <Eye size={15} /> : (name[0] ?? "?").toUpperCase()}
          </span>
        ) : (
          <AccountMini account={current} />
        )}
        <span className="apName">{name}</span>
        {value !== null && <span className="apTotal">· {(current as AccountView | null)?.pending ? "Reading…" : money(current)}</span>}
        {value !== null && value >= 0 && <ViaNym compact />}
        {!mustPick && <ChevronDown size={16} className="apChevron" aria-hidden />}
      </button>
      {hint && <p className="apHint">{hint}</p>}
      {shown && (
        <div className="apPop">
          {mustPick && <p className="apAsk">Pick the account {appName} sees, or create one.</p>}
          <div className="apMenu" role="listbox" aria-label={`Account for ${appName}`} ref={list}>
            <button type="button" role="option" aria-selected={isMain} onClick={() => pick(MAIN_ACCOUNT)}>
              <span className="apAvatar public" aria-hidden>
                <Eye size={14} />
              </span>
              <span className="apOpt">
                <b>Main account (public)</b>
                <small>
                  Your main address · public, linked to you{mainWallet && <span> · {usdc(mainWallet)}</span>}
                </small>
              </span>
              {isMain && <Check size={16} className="apCheck" aria-hidden />}
            </button>
            {own.map(option)}
            {sites.length > 0 && (
              <div role="group" aria-label="Site accounts" className="apSites">
                <button type="button" className="apSitesToggle" aria-expanded={sitesOpen || siteChosen} onClick={() => setSitesOpen((o) => !o)}>
                  Site accounts ({sites.length}) <ChevronDown size={14} aria-hidden />
                </button>
                {(sitesOpen || siteChosen) && sites.map(option)}
              </div>
            )}
          </div>
          {/* Never only "Main account (public)" with no sign: the accounts are being read, or shown as last known. */}
          {accounts === null && !recovering && !error && (
            <p className="apNote" role="status">
              <LoaderCircle size={13} className="prSpin" aria-hidden /> Reading your accounts…
            </p>
          )}
          {accounts !== null && stale && !recovering && (
            <p className="apNote" role="status">
              <LoaderCircle size={13} className="prSpin" aria-hidden /> Updating your accounts…
            </p>
          )}
          {recovering && (
            <p className="apNote" role="status">
              Still finding your accounts… More can appear here.
            </p>
          )}
          {error && (
            <p className="apNote" role="alert">
              Couldn&apos;t read your accounts.{" "}
              <button type="button" className="prLink" onClick={() => void reload()}>
                Try again
              </button>
            </p>
          )}
          <div className="apFoot">
            <button type="button" className="key sm" onClick={() => openAccounts({ create: {}, from })}>
              <Plus size={15} aria-hidden /> Create account
            </button>
            <button type="button" className="key sm ghost" onClick={() => openAccounts({ from })}>
              <Settings2 size={15} aria-hidden /> Manage accounts
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
