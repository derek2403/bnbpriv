"use client";
// One account's settings, opened from its gear on the Profile page. Every account has spending limits and alerts.
// The main account adds read access for an accountant (and, for an accountant, accounts shared with this wallet),
// what anyone can see of it, and its one-time receive addresses; a sub-wallet adds its name, what it holds, the
// approvals it has given, what anyone can see of it and its secret rules.
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  ASSETS,
  formatAmount,
  maskRpcUrl,
  rpcUrlProblem,
  WrongPasscodeError,
  type AccessGrant,
  type ActivityItem,
  type Approval,
  type Progress,
  type PublicView,
  type ReceiveAddress,
  type SharedAccount,
  type SignIntent,
  type SubWallet,
  type SubWalletRule,
} from "@snap/utils/mock";

import { Fuel, RefreshCw } from "lucide-react";

import { accountColor, appNameOf } from "./AccountPicker";
import { isCancel } from "./ConfirmSheet";
import CopyAddress from "./CopyAddress";
import type { Account } from "./data";
import { total, usd } from "./data";
import Dialog from "./Dialog";
import { AppImage, hasAppImage, TokenIcon } from "./Icons";
import { useAccountSettings, type AccountSettings } from "./limits";
import { mask, maskAmounts, useHideBalances } from "./privacy";
import { PROTECTION_PRIVATE, PROTECTION_PUBLIC, requestAlertPermission, useProtection } from "./protection";
import { coreMode, getSnap, ownRpcNeedsReload, ownRpcUrl, setOwnRpcUrl, sourceOf, subscribeOwnRpc, testRpcUrl } from "./snap";
import { useNetworkMode } from "./nym/hooks";
import { openAccounts, type AccountsRequest } from "./accountsNav";
import { useFeePlan } from "./accountStore";
import { errorText } from "./errors";
import { autoGasEnabled, mainFeePayer } from "./gas";
import { AccountFeeActions, accountFeeHelpText } from "./GasActions";
import { AccountCard } from "./Objects";
import Qr from "./Qr";
import { InfoRow } from "./Surfaces";
import TxLink from "./TxLink";

const plain = (e: unknown) => errorText(e);
const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const date = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const isAddress = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a.trim());
/** An area the live core doesn't cover yet: its section hides rather than breaking the panel. */
const notLive = (e: unknown) => e instanceof Error && e.name === "NotLiveYetError";
const STEP: Record<Progress["step"], string> = {
  encrypting: "Hiding the amount",
  signing: "Signing",
  sending: "Sending",
  confirming: "Waiting for confirmation",
  decrypting: "Reading",
  "waiting-batch": "Waiting",
  "waiting-relay": "In the relay",
  unwrapping: "Finishing up",
};
const stepText = (p: Progress) => `${p.detail ?? STEP[p.step]}…`;
/** Said calmly when the user cancels the confirmation sheet. */
const CANCELLED = "Cancelled. Nothing was sent.";

// ------------------------------------------------------------------ what each action signs, for the confirmation sheet

/** The tokens read access covers: their private balances and transfer amounts. */
const SHARED_TOKENS = Object.keys(ASSETS).join(", ");

/** Giving `viewer` read access for `days` days (Zama ACL, live/access.ts: one transaction for every token). */
function grantIntent(viewer: string, days: number): SignIntent {
  const until = date(Date.now() + days * 86_400_000);
  return {
    title: `Give read access until ${until}`,
    rows: [
      { label: "To", value: viewer },
      { label: "Until", value: `${until} (${days} days)` },
      { label: "They can read", value: `Your private balances and transfer amounts in ${SHARED_TOKENS}` },
      { label: "They can't", value: "Move anything, or see your perps and market positions" },
    ],
    public: ["Your main address and theirs, and that you gave them access", "The end date"],
    private: ["What they can read: your balances and amounts stay hidden from everyone else"],
    feePayer: mainFeePayer(),
    steps: [{ label: "Give access", functionName: "multicall" }],
  };
}

/** Ending `g`'s read access. */
function revokeAccessIntent(g: AccessGrant): SignIntent {
  return {
    title: `End read access for ${g.label ?? "this viewer"}`,
    rows: [
      { label: "Viewer", value: g.viewer },
      { label: "Had access until", value: date(g.until) },
      { label: "Note", value: "They can't read anything new after this. What they already saw, they may have kept." },
    ],
    public: ["Your main address and theirs, and that you ended their access, and when"],
    private: ["Your balances and amounts, as before"],
    feePayer: mainFeePayer(),
    steps: [{ label: "End access", functionName: "multicall" }],
  };
}

/** Whether `token` is a private (confidential) token: its approvals are operators, set with setOperator. */
const isPrivateToken = (token: string) => Object.values(ASSETS).some((x) => x.confidential.toLowerCase() === token.toLowerCase());

/** Revoking sub-wallet `w`'s approval `a`: a transaction from the sub-wallet that sets it to zero. */
function revokeApprovalIntent(w: { label: string; address: string } | null, a: Approval): SignIntent {
  const to = a.spenderName ? `${a.spenderName} · ${a.spender}` : a.spender;
  const privateToken = isPrivateToken(a.token);
  return {
    title: `Revoke ${a.spenderName ?? shortAddress(a.spender)}'s ${a.tokenSymbol} approval`,
    rows: [
      { label: "Account", value: w ? `${w.label} · ${w.address}` : "This account" },
      { label: "Approved", value: to },
      { label: "Can take now", value: `${allowanceText(a)} ${a.tokenSymbol}` },
      { label: "After this", value: "Nothing" },
    ],
    public: ["That the account ended this approval, and when (approvals are public on-chain)"],
    private: [],
    steps: [privateToken ? { label: "Revoke", functionName: "setOperator" } : { label: "Revoke", functionName: "approve" }],
  };
}

/** Cancelling secret rule `r` on sub-wallet `w` (SnapRules.cancel, from the sub-wallet). */
function cancelRuleIntent(w: { label: string; address: string } | null, r: SubWalletRule): SignIntent {
  return {
    title: `Cancel stop-loss rule ${r.ruleId}`,
    rows: [
      { label: "Account", value: w ? `${w.label} · ${w.address}` : "This account" },
      { label: "Rule", value: `Market ${r.marketId} · ${r.below ? "at or below" : "at or above"} $${r.price}` },
      { label: "After this", value: "The keeper can never run it" },
    ],
    public: [`That the account cancelled rule ${r.ruleId}, and when`],
    private: ["The rule's price and direction stay encrypted"],
    steps: [{ label: "Cancel the rule", functionName: "cancel" }],
  };
}

/** An allowance in its token's own units: public tokens have their own decimals, private ones 6. */
function allowanceText(a: Approval) {
  if (a.allowance === null) return "Unlimited";
  const asset = Object.values(ASSETS).find((x) => x.underlying.toLowerCase() === a.token.toLowerCase());
  return formatAmount(a.allowance, asset?.underlyingDecimals ?? 6, 4);
}

/** Transfers, newest first, with the amount where it can be read and "Hidden" where it can't. */
function Transfers({ items, hidden, empty }: { items: ActivityItem[]; hidden: boolean; empty: string }) {
  if (!items.length) return <p className="asEmpty">{empty}</p>;
  return (
    <>
      {items.map((t) => (
        <div className="asItem" key={t.id}>
          <span className="asItemText">
            <strong>{maskAmounts(hidden, t.description)}</strong>
            <small>
              {t.counterparty && !/^0x0{40}$/i.test(t.counterparty) ? `${shortAddress(t.counterparty)} · ` : ""}
              {date(t.at)}
              <TxLink hash={t.hash} before=" · " />
            </small>
          </span>
          <span className="asValue">
            {t.amount !== null
              ? mask(hidden, `${formatAmount(t.amount)} ${t.asset ?? ""}`)
              : t.kind === "shield" || t.kind === "unshield"
                ? "Public"
                : "Hidden"}
          </span>
        </div>
      ))}
    </>
  );
}

/**
 * What anyone can learn about an address: which private balances it has (not how much), its public tokens, and its
 * transfers with the amounts hidden, except where the chain shows them (shielding and unshielding). Read on request:
 * an account's read goes through the Nym mixnet (outside Fast), which is slow.
 */
function PublicViewSection({ address, isSub }: { address: string; isSub?: boolean }) {
  const { hidden } = useHideBalances();
  const [view, setView] = useState<PublicView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  async function load() {
    setError("");
    setLoading(true);
    try {
      const snap = await getSnap();
      setView(await snap.balances.publicView(address as `0x${string}`));
    } catch (e) {
      setError(notLive(e) ? "Not available on testnet yet." : plain(e));
    } finally {
      setLoading(false);
    }
  }
  return (
    <Section
      title="What anyone can see"
      note={
        isSub
          ? "Anyone can look this account up on-chain. Funded through the relay, it shows no direct transfer from your main account. After its first transaction it runs SNAP!'s account code and SNAP!'s sponsor usually sends its transactions, so anyone can tell it's a SNAP! account (not whose)."
          : "Anyone can look your address up on-chain. This is what they find."
      }
    >
      {view && (
        <>
          <div className="asItem">
            <span className="asItemText">
              <strong>Private balances</strong>
              <small>{view.confidentialTokens.length ? `${view.confidentialTokens.join(", ")} · amounts hidden` : "None"}</small>
            </span>
          </div>
          <div className="asSub">
            <strong>Public tokens</strong>
            {view.publicBalances.filter((b) => b.amount > 0n).length ? (
              view.publicBalances
                .filter((b) => b.amount > 0n)
                .map((b) => (
                  <div className="asItem" key={b.asset}>
                    <span className="asItemText">
                      <strong>{b.asset}</strong>
                    </span>
                    <span className="asValue">{mask(hidden, formatAmount(b.amount, ASSETS[b.asset]?.decimals ?? 6, 4))}</span>
                  </div>
                ))
            ) : (
              <p className="asEmpty">None.</p>
            )}
          </div>
          <div className="asSub">
            <strong>Transfers</strong>
            <p className="asNote">
              Who and when are public. Amounts are hidden, except when shielding or unshielding: those are shown, or marked Public when too
              old to load here.
            </p>
            <Transfers items={view.transactions.slice(0, 10)} hidden={hidden} empty="None yet." />
          </div>
        </>
      )}
      <button className="key wide" disabled={loading} onClick={load}>
        {loading ? "Looking it up…" : view ? "Check again" : "Show what's public"}
      </button>
      {error && <p className="asError">{error}</p>}
    </Section>
  );
}

/**
 * The accountant's side of read access: this wallet's main address (to give the owner), and the account an owner
 * shared with it, read with this wallet's own key.
 */
function SharedWithMe() {
  const { hidden } = useHideBalances();
  const [me, setMe] = useState("");
  const [owner, setOwner] = useState("");
  const [shared, setShared] = useState<SharedAccount | null>(null);
  const [working, setWorking] = useState("");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    void getSnap()
      .then((snap) => setMe(snap.keys.address()))
      .catch(() => {});
  }, []);
  async function view(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!isAddress(owner)) return setError("Enter the owner's full 0x address");
    setWorking("Starting…");
    try {
      const snap = await getSnap();
      setShared(await snap.access.readAs(owner.trim() as `0x${string}`, { onProgress: (p) => setWorking(stepText(p)) }));
    } catch (err) {
      setShared(null);
      setError(notLive(err) ? "Not available on testnet yet." : plain(err));
    } finally {
      setWorking("");
    }
  }
  return (
    <Section title="View an account shared with you" note="If someone gave your address read access, see their private balances and transfers here.">
      {me && (
        <div className="asItem">
          <span className="asItemText">
            <strong>Your address to give them</strong>
            <small>{shortAddress(me)}</small>
          </span>
          <button
            className="key sm"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(me);
                setCopied(true);
                setTimeout(() => setCopied(false), 1400);
              } catch {}
            }}
          >
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      )}
      <form className="asGrant" onSubmit={view}>
        <input placeholder="Owner's 0x address" value={owner} onChange={(e) => setOwner(e.target.value)} aria-label="Owner's address" />
        <button type="submit" className="key sm primary" disabled={!!working || !owner.trim()}>
          View
        </button>
      </form>
      {working && <p className="asNote">{working}</p>}
      {shared && !working && (
        <>
          <p className="asNote">
            {shortAddress(shared.owner)} · shared until {date(shared.until)}
          </p>
          {shared.balances.map((b) => (
            <div className="asItem" key={b.asset}>
              <span className="asItemText">
                <strong>{b.asset}</strong>
                <small>{mask(hidden, formatAmount(b.amount))}</small>
              </span>
              <span className="asValue">{mask(hidden, usd(b.usd ?? 0))}</span>
            </div>
          ))}
          <div className="asSub">
            <strong>Transfers</strong>
            <Transfers items={shared.transactions.slice(0, 20)} hidden={hidden} empty="None yet." />
          </div>
        </>
      )}
      {error && <p className="asError">{error}</p>}
    </Section>
  );
}

function Switch({ on, label, onChange }: { on: boolean; label: string; onChange: (on: boolean) => void }) {
  return (
    <button className="asSwitchRow" role="switch" aria-checked={on} onClick={() => onChange(!on)}>
      <span>{label}</span>
      <span className={`toggle asToggle${on ? " on" : ""}`} aria-hidden />
    </button>
  );
}

/** A limit that is off (no limit) or a dollar amount. */
function Limit({
  label,
  hint,
  value,
  fallback,
  extra,
  onChange,
}: {
  label: string;
  hint: string;
  value: number | null;
  fallback: number;
  extra?: string;
  onChange: (v: number | null) => void;
}) {
  const [draft, setDraft] = useState(value === null ? "" : String(value));
  useEffect(() => setDraft(value === null ? "" : String(value)), [value]);
  const on = value !== null;
  function commit() {
    const n = Number(draft.replace(/[$,\s]/g, ""));
    if (Number.isFinite(n) && n >= 0) onChange(Math.round(n * 100) / 100);
    else setDraft(String(value ?? fallback));
  }
  return (
    <div className="asLimit">
      <div className="asLimitHead">
        <span className="asLimitText">
          <strong>{label}</strong>
          <small>{hint}</small>
        </span>
        <button className="toggle" role="switch" aria-checked={on} aria-label={`${label} limit`} onClick={() => onChange(on ? null : fallback)} />
      </div>
      {on && (
        <label className="asMoney">
          <span>$</span>
          <input
            inputMode="decimal"
            value={draft}
            aria-label={label}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          />
          {extra && <small>{extra}</small>}
        </label>
      )}
    </div>
  );
}

function Section({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="asSection">
      <h3>{title}</h3>
      {note && <p className="asNote">{note}</p>}
      {children}
    </section>
  );
}

/**
 * Liquidation protection for SNAP! perps on the main account (protection.ts): a hidden stop-loss at the price where a
 * position's health would fall to the chosen level, which the keeper enforces. SnapPerps can't add margin or close
 * part of a position, so the only action is closing it. Sub-wallet positions live on public protocols, where a stop
 * needs that protocol's own close action: the core can keep one (subWallets.setStopLoss), but no app offers it yet.
 */
function Protection({ settings, save, isSub }: { settings: AccountSettings; save: (p: Partial<AccountSettings>) => void; isSub?: boolean }) {
  const watcher = useProtection();
  // Turning it on is the user's approval for what protection then signs on its own (protection.ts pre-confirms
  // those transactions, so a stop never waits on a tap): it asks here, once, and says so.
  const [asking, setAsking] = useState(false);
  if (isSub) return <p className="asEmpty">Automatic liquidation protection covers SNAP! perps on your main account.</p>;
  return (
    <>
        <Switch
          on={settings.protection}
          label="Liquidation protection"
          onChange={(on) => {
            if (on) setAsking(true);
            else {
              setAsking(false);
              save({ protection: false });
            }
          }}
        />
        {asking && !settings.protection && (
          <div className="asSub" role="group" aria-label="Turn on liquidation protection">
            <strong>It acts without asking each time</strong>
            <p className="asNote">
              While SNAP! is open and unlocked, protection sets a hidden stop-loss on each SNAP! perps position on your main account, and closes a
              position at once if its health is already at your level. You won&apos;t see a confirmation for these: turning protection on is your
              approval. Turn it off any time.
            </p>
            <p className="asNote">
              {autoGasEnabled()
                ? "Each is a transaction from your main account. Its network fee is paid in BNB, or by your gas account when the BNB runs low."
                : "Each is a transaction from your main account, with a small network fee in BNB."}
            </p>
            <p className="asNote">Public: {PROTECTION_PUBLIC[0]!.toLowerCase() + PROTECTION_PUBLIC.slice(1)}.</p>
            <p className="asNote">Private: {PROTECTION_PRIVATE[0]!.toLowerCase() + PROTECTION_PRIVATE.slice(1)}.</p>
            <div className="asKeyActions">
              <button className="key sm" onClick={() => setAsking(false)}>
                Not now
              </button>
              <button
                className="key sm primary"
                onClick={() => {
                  setAsking(false);
                  save({ protection: true });
                }}
              >
                Turn on
              </button>
            </div>
          </div>
        )}
        {settings.protection && (
          <>
          <div className="asPair">
            <label>
              Act when health falls to
              <select value={settings.protectAt} onChange={(e) => save({ protectAt: Number(e.target.value) })}>
                <option value={1.1}>1.1</option>
                <option value={1.2}>1.2</option>
                <option value={1.5}>1.5</option>
                <option value={2}>2.0</option>
              </select>
            </label>
            <label>
              Then
              <select value="reduce" onChange={(e) => save({ protectBy: e.target.value as AccountSettings["protectBy"] })}>
                <option value="reduce">Close the position</option>
                <option value="top-up" disabled>
                  Top up margin — not supported on SNAP! perps yet
                </option>
              </select>
            </label>
          </div>
          <p className="asNote prNote">
            Health is a position&apos;s equity over what it needs to stay open; 1.0 is liquidation. Each SNAP! perps position gets a hidden
            stop-loss where its health would be {settings.protectAt.toFixed(1)}, and the keeper closes it there. Protection sends these on its
            own, without a confirmation each time. Stops it sets stay until you change them.
          </p>
          {watcher.positions.length > 0 && (
            <div className="prList">
              {watcher.positions.map((p) => (
                <div className="asItem" key={p.id}>
                  <span className="asItemText">
                    <strong>{p.label}</strong>
                    <small>
                      Health {p.health.toFixed(2)}
                      {p.stop !== null && ` · stop-loss at $${p.stop.toLocaleString("en-US", { maximumFractionDigits: p.stop < 10 ? 4 : 2 })}`}
                    </small>
                  </span>
                  <span className={`asStatus ${p.state}`}>
                    {p.state === "covered" ? "Protected" : p.state === "setting" ? "Setting stop" : p.state === "closing" ? "Closing" : "Failed"}
                  </span>
                </div>
              ))}
            </div>
          )}
          {watcher.detail && <p className="asNote">{watcher.detail[0]!.toUpperCase() + watcher.detail.slice(1)}…</p>}
          {watcher.error && <p className="asError">{watcher.error}</p>}
          </>
        )}
    </>
  );
}

function MainSections({ settings, save, address }: { settings: AccountSettings; save: (p: Partial<AccountSettings>) => void; address: string }) {
  const [grants, setGrants] = useState<AccessGrant[] | null | undefined>(null);
  const [receives, setReceives] = useState<ReceiveAddress[] | null>(null);
  const [viewer, setViewer] = useState("");
  const [days, setDays] = useState(30);
  // What is running: "grant", or the viewer being revoked, with its progress.
  const [busy, setBusy] = useState<{ what: string; text: string } | null>(null);
  const [notice, setNotice] = useState("");
  const [noticeHash, setNoticeHash] = useState<string>();
  const [accessError, setAccessError] = useState("");
  const [error, setError] = useState("");

  async function loadGrants() {
    const snap = await getSnap();
    try {
      setGrants(await snap.access.list());
    } catch (e) {
      if (notLive(e)) setGrants(undefined);
      else {
        setGrants([]);
        setAccessError(`Couldn't check who has access: ${plain(e)}`);
      }
    }
  }
  async function loadReceives() {
    const snap = await getSnap();
    setReceives(await snap.payments.receiveAddresses());
  }
  useEffect(() => {
    void loadGrants();
    loadReceives().catch((e) => setError(plain(e)));
  }, []);

  async function grant(e: React.FormEvent) {
    e.preventDefault();
    setAccessError("");
    setNotice("");
    setNoticeHash(undefined);
    if (!isAddress(viewer)) return setAccessError("Enter the accountant's full 0x address");
    setBusy({ what: "grant", text: "Starting…" });
    try {
      const snap = await getSnap();
      const r = await snap.access.grant(viewer.trim() as `0x${string}`, days, "Accountant", {
        onProgress: (p) => setBusy({ what: "grant", text: stepText(p) }),
        intent: grantIntent(viewer.trim(), days),
      });
      setViewer("");
      setNotice("Access given. It can take a few minutes before they can read it.");
      setNoticeHash(r.hash);
      await loadGrants();
    } catch (err) {
      // Cancelled in the confirmation sheet: nothing went out, and the address stays filled in to try again.
      if (isCancel(err)) setNotice(CANCELLED);
      else setAccessError(plain(err));
    } finally {
      setBusy(null);
    }
  }
  async function revoke(g: AccessGrant) {
    const who = g.viewer;
    setAccessError("");
    setNotice("");
    setNoticeHash(undefined);
    setBusy({ what: who, text: "Starting…" });
    try {
      const snap = await getSnap();
      const r = await snap.access.revoke(who, { onProgress: (p) => setBusy({ what: who, text: stepText(p) }), intent: revokeAccessIntent(g) });
      setNotice("Access ended.");
      setNoticeHash(r.hash);
      await loadGrants();
    } catch (err) {
      if (isCancel(err)) setNotice(CANCELLED);
      else setAccessError(plain(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      {grants !== undefined && (
      <Section
        title="Read access"
        note="Let an accountant's wallet see your private balances and transfer amounts until a date you choose. They can't move anything. Perps and market positions stay hidden."
      >
        {grants === null && <p className="asEmpty">Checking…</p>}
        {grants?.map((g) => (
          <div className="asItem" key={g.viewer}>
            <span className="asItemText">
              <strong>{g.label ?? "Viewer"}</strong>
              <small>
                {shortAddress(g.viewer)} · until {date(g.until)}
                <TxLink hash={g.hash} before=" · " />
              </small>
            </span>
            <button className="key sm" disabled={!!busy} onClick={() => revoke(g)}>
              {busy?.what === g.viewer ? "Ending…" : "Revoke"}
            </button>
          </div>
        ))}
        <form className="asGrant" onSubmit={grant}>
          <input placeholder="Accountant's 0x address" value={viewer} onChange={(e) => setViewer(e.target.value)} aria-label="Accountant's address" />
          <select value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="For how long">
            <option value={7}>7 days</option>
            <option value={30}>30 days</option>
            <option value={90}>90 days</option>
            <option value={365}>1 year</option>
          </select>
          <button type="submit" className="key sm primary" disabled={!!busy || !viewer.trim()}>
            {busy?.what === "grant" ? "Giving…" : "Give access"}
          </button>
        </form>
        {busy && <p className="asNote">{busy.text}</p>}
        <p className="asNote">
          Giving and ending access are public on-chain: anyone can see that your address shared with theirs, and until when, but not what
          they see. The list shows access given from this device.
        </p>
        {notice && (
          <p className="asNote">
            {notice}
            <TxLink hash={noticeHash} before=" " />
          </p>
        )}
        {accessError && <p className="asError">{accessError}</p>}
      </Section>
      )}
      <SharedWithMe />
      <PublicViewSection address={address} />
      <Section title="Secret rules" note="The keeper only learns when to act, never your numbers.">
        <Protection settings={settings} save={save} />
        <p className="asEmpty">Stop-loss and take-profit for SNAP! perps are set on each position.</p>
      </Section>
      <Section title="One-time receive addresses" note="Fresh addresses for private receive. Payments into them reach your private balance through the relay.">
        {receives && !receives.length && <p className="asEmpty">None yet. Make one from Receive.</p>}
        {receives?.map((r) => (
          <div className="asItem" key={r.address}>
            <span className="asItemText">
              <strong>{r.label ?? `Receive address ${r.index + 1}`}</strong>
              <small>{shortAddress(r.address)}</small>
            </span>
            <span className={`asStatus ${r.status}`}>{r.status[0]!.toUpperCase() + r.status.slice(1)}</span>
          </div>
        ))}
      </Section>
      {error && <p className="asError">{error}</p>}
    </>
  );
}

/** What a revoke or cancel did, with its transaction on BscScan (live only; the words alone in demo mode). */
function SentNote({ text, hash }: { text: string; hash: string }) {
  return (
    <p className="asNote" role="status">
      {text}
      <TxLink hash={hash} before=" " />
    </p>
  );
}

function SubSections({ index, settings, save, close }: { index: number; settings: AccountSettings; save: (p: Partial<AccountSettings>) => void; close: () => void }) {
  const { hidden } = useHideBalances();
  const [wallet, setWallet] = useState<SubWallet | null>(null);
  const [approvals, setApprovals] = useState<Approval[] | null | undefined>(null);
  const [rules, setRules] = useState<SubWalletRule[] | null | undefined>(undefined);
  const [error, setError] = useState("");
  const [revoking, setRevoking] = useState<{ id: string; text: string } | null>(null);
  const [approvalError, setApprovalError] = useState("");
  // Where the user last cancelled a confirmation sheet, to say so calmly next to it.
  const [cancelled, setCancelled] = useState<"approvals" | "rules" | null>(null);
  // The last revoke or cancel that went through, with its transaction (a BscScan link, live).
  const [sent, setSent] = useState<{ where: "approvals" | "rules"; text: string; hash: string } | null>(null);
  /** Funding and moving back happen on the Accounts page (several tokens under one sheet): close and open it there. */
  const manage = (req: AccountsRequest) => {
    close();
    openAccounts({ account: index, ...req });
  };
  const held = wallet?.balances.some((b) => b.amount > 0n) ?? false;
  const plan = useFeePlan(index);

  async function load() {
    const snap = await getSnap();
    const [list, a] = await Promise.all([
      snap.subWallets.list(),
      snap.subWallets.approvals(index).catch((e) => {
        // An area not live yet hides its section; any other failure shows.
        if (!notLive(e)) setApprovalError(`Couldn't read the approvals: ${plain(e)}`);
        return notLive(e) ? undefined : [];
      }),
    ]);
    setWallet(list.find((w) => w.index === index) ?? null);
    setApprovals(a);
    setRules(snap.subWallets.rules ? (await snap.subWallets.rules(index)).filter((r) => r.state === "active") : null);
  }
  useEffect(() => {
    load().catch((e) => setError(plain(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index]);

  async function revoke(a: Approval) {
    setApprovalError("");
    setCancelled(null);
    setSent(null);
    const id = `${a.token}-${a.spender}`;
    setRevoking({ id, text: "Starting…" });
    try {
      const snap = await getSnap();
      const r = await snap.subWallets.revokeApproval(index, a.token, a.spender, {
        onProgress: (p) => setRevoking({ id, text: stepText(p) }),
        intent: revokeApprovalIntent(wallet, a),
      });
      setSent({ where: "approvals", text: `Revoked ${a.spenderName ?? shortAddress(a.spender)}.`, hash: r.hash });
      setApprovals((list) => list?.filter((x) => !(x.token === a.token && x.spender === a.spender)) ?? null);
    } catch (e) {
      if (isCancel(e)) setCancelled("approvals");
      else setApprovalError(plain(e));
    } finally {
      setRevoking(null);
    }
  }
  async function cancel(rule: SubWalletRule) {
    setError("");
    setCancelled(null);
    setSent(null);
    try {
      const snap = await getSnap();
      const r = await snap.subWallets.cancelRule?.(index, rule.ruleId, { intent: cancelRuleIntent(wallet, rule) });
      if (r) setSent({ where: "rules", text: `Cancelled rule ${String(rule.ruleId)}.`, hash: r.hash });
      await load();
    } catch (e) {
      if (isCancel(e)) setCancelled("rules");
      else setError(plain(e));
    }
  }

  return (
    <>
      <Section title="Holdings">
        {wallet?.balances.filter((b) => b.amount > 0n).map((b) => (
          <div className="asItem asCoin" key={b.asset}>
            <TokenIcon symbol={b.asset} size={34} />
            <span className="asItemText">
              <strong>{b.asset}</strong>
              <small>{mask(hidden, formatAmount(b.amount))}</small>
            </span>
            <span className="asValue">{mask(hidden, usd(b.usd ?? 0))}</span>
          </div>
        ))}
        {wallet && !held && <p className="asEmpty">Empty. Add funds on the Accounts page.</p>}
        {/* No separate "Gas" row: BNB above already counts native BNB with WBNB, and an account needs no BNB for fees.
            How it pays them, as on its Accounts card (snap.sponsor.plan). */}
        {plan && (
          <InfoRow icon={<Fuel />} tone="butter" className="asFee">
            {plan.text}
            {plan.payer === "none" && ` · ${accountFeeHelpText(wallet?.label)}.`}
          </InfoRow>
        )}
        {plan?.payer === "none" && (
          <AccountFeeActions addUsdc={() => manage({ fund: [{ asset: "USDC", amount: "" }] })} className="key sm" wrapClass="asKeyActions" />
        )}
        <div className="asMoveKeys">
          <button className="key primary wide" onClick={() => manage({ fund: [{ asset: "USDC", amount: "" }] })}>
            Add funds
          </button>
          {held && (
            <button className="key wide" onClick={() => manage({ moveBack: true })}>
              Move to private balance
            </button>
          )}
        </div>
      </Section>
      {approvals !== undefined && (
      <Section
        title="Approvals"
        note="What this account lets an app or contract take from it. Revoking is one transaction from the account: its network fee is paid like its others (in its USDC, WBNB or BNB, or by your gas account), and the sheet shows how much before you confirm."
      >
        {approvals === null && <p className="asEmpty">Checking…</p>}
        {approvals && !approvals.length && <p className="asEmpty">None.</p>}
        {approvals?.map((a) => (
          <div className="asItem" key={`${a.token}-${a.spender}`}>
            <span className="asItemText">
              <strong>{a.spenderName ?? shortAddress(a.spender)}</strong>
              <small>
                {a.tokenSymbol} · {allowanceText(a)}
              </small>
            </span>
            <button className="key sm" disabled={!!revoking} onClick={() => revoke(a)}>
              {revoking?.id === `${a.token}-${a.spender}` ? "Revoking…" : "Revoke"}
            </button>
          </div>
        ))}
        {revoking && <p className="asNote">{revoking.text}</p>}
        {cancelled === "approvals" && <p className="asNote">{CANCELLED}</p>}
        {sent?.where === "approvals" && <SentNote text={sent.text} hash={sent.hash} />}
        {approvalError && <p className="asError">{approvalError}</p>}
      </Section>
      )}
      {wallet && <PublicViewSection address={wallet.address} isSub />}
      <Section title="Secret rules" note="The keeper only learns when to act, never your numbers.">
        <Protection settings={settings} save={save} isSub />
        <div className="asSub">
          <strong>Stop-losses</strong>
          {rules === undefined ? null : rules === null || !rules.length ? (
            <p className="asEmpty">None. Stop-losses for accounts can&apos;t be set from the apps yet.</p>
          ) : (
            rules.map((r) => (
              <div className="asItem" key={String(r.ruleId)}>
                <span className="asItemText">
                  <strong>Rule {String(r.ruleId)}</strong>
                  <small>
                    Market {r.marketId} · {r.below ? "at or below" : "at or above"} {mask(hidden, `$${r.price}`)}
                    <TxLink hash={r.hash} before=" · " />
                  </small>
                </span>
                <button className="key sm" onClick={() => cancel(r)}>
                  Cancel
                </button>
              </div>
            ))
          )}
          {cancelled === "rules" && <p className="asNote">{CANCELLED}</p>}
          {sent?.where === "rules" && <SentNote text={sent.text} hash={sent.hash} />}
        </div>
      </Section>
      {error && <p className="asError">{error}</p>}
    </>
  );
}

/** One account's private key, behind the passcode, to use that single account in another wallet. */
function PrivateKey({ account, isSub }: { account: { kind: "main" } | { kind: "subWallet"; index: number }; isSub: boolean }) {
  const [asking, setAsking] = useState(false);
  const [passcode, setPasscode] = useState("");
  const [key, setKey] = useState("");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  return (
    <Section
      title="Private key"
      note={
        isSub
          ? "Opens just this account in another wallet, like MetaMask. Your other accounts stay out of it."
          : "Opens just your main account in another wallet. Your accounts have their own keys; your recovery phrase finds again every account you used."
      }
    >
      {key ? (
        <>
          <code className="asKey">{key}</code>
          <p className="asWarn">Anyone with this key controls this account. Never share it or paste it into a website.</p>
          <div className="asKeyActions">
            <button
              className="key sm"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(key);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                } catch {}
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
            <button className="key sm" onClick={() => setKey("")}>
              Hide
            </button>
          </div>
        </>
      ) : asking ? (
        <form
          className="asGrant"
          onSubmit={async (e) => {
            e.preventDefault();
            setError("");
            try {
              const snap = await getSnap();
              setKey(await snap.keys.revealPrivateKey(passcode, account));
              setPasscode("");
              setAsking(false);
            } catch (err) {
              setError(err instanceof WrongPasscodeError ? "That passcode isn't right." : plain(err));
            }
          }}
        >
          <input type="password" autoFocus autoComplete="current-password" placeholder="Passcode" aria-label="Passcode" value={passcode} onChange={(e) => setPasscode(e.target.value)} />
          <button type="submit" className="key sm primary" disabled={!passcode}>
            Show key
          </button>
        </form>
      ) : (
        <button className="key wide" onClick={() => setAsking(true)}>
          Show private key
        </button>
      )}
      {error && <p className="asError">{error}</p>}
    </Section>
  );
}

// ------------------------------------------------------------------ Profile > Advanced: your own RPC

const noOwnRpc = () => undefined;

/** What the own RPC sees in each network mode (utils/src/routing.ts ownRpcAllowed: never an account's request outside Fast). */
const OWN_RPC_SEES: Record<"balanced" | "maximum" | "fast", string> = {
  balanced: "It sees requests about your main account and public data, never your accounts': theirs go through Nym to the public nodes. It sees your IP address.",
  maximum: "It sees requests about your main account and public data, never your accounts': theirs go through Nym to the public nodes. It doesn't see your IP address.",
  fast: "It sees every request, your accounts' too, with your IP address.",
};

/**
 * Profile > Advanced: the user's own BNB testnet RPC URL (an Alchemy or NodeReal endpoint), kept on this device only
 * (snap.ts). Test asks it for its chain id (eth_chainId names nobody); Save tests it the same way if it wasn't yet,
 * and only a BNB testnet answer is saved. From then the core tries it first for public and main-account calls (in
 * Fast for every call), with the public nodes after it. In Balanced a host saved after the page loaded is used direct
 * only after a reload ("Reload now"). Once saved it is shown masked: the URL holds the user's API key. Rows for a
 * `dkCard dkSettings` card.
 */
export function OwnRpcSetting() {
  const saved = useSyncExternalStore(subscribeOwnRpc, ownRpcUrl, noOwnRpc);
  const mode = useNetworkMode();
  const needsReload = useSyncExternalStore(subscribeOwnRpc, ownRpcNeedsReload, () => false);
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState("");
  const [result, setResult] = useState<{ testing: true } | { ok: true; text: string; url: string } | { ok: false; text: string } | null>(null);
  const live = coreMode() === "live";
  const typed = url.trim();
  const problem = typed ? rpcUrlProblem(typed) : undefined;
  const testing = !!result && "testing" in result;
  const passed = !!result && "ok" in result && result.ok && result.url === typed;

  async function test() {
    if (!typed || problem) return false;
    setResult({ testing: true });
    const r = await testRpcUrl(typed);
    setResult(r.ok ? { ok: true, url: typed, text: `It answered as BNB testnet (chain 97) in ${(r.ms / 1000).toFixed(1)} s.` } : { ok: false, text: r.error });
    return r.ok;
  }
  /** Saved only once it answered as BNB testnet: another chain's node would show wrong balances. */
  async function save() {
    if (!passed && !(await test())) return;
    try {
      setOwnRpcUrl(typed);
      setUrl("");
      setEditing(false);
      setResult(null);
    } catch (e) {
      setResult({ ok: false, text: plain(e) });
    }
  }

  return (
    <div className="nymBlock ownRpc">
      <span className="nymText">
        Your own RPC URL (optional)
        <small>{saved ? `${maskRpcUrl(saved)} · tried first, public nodes after it` : "None · the public BNB testnet nodes"}</small>
      </span>
      <p className="abNote">
        An Alchemy, NodeReal or other BNB testnet endpoint can make the wallet faster. But your provider can link the addresses it sees together through the
        API key in the URL. {OWN_RPC_SEES[live ? mode : "fast"]} That&apos;s why the public nodes are the default. The URL stays on this device.
      </p>
      {needsReload && (
        <div className="abForm">
          <p className="abNote">Applies after the page reloads. Until then its requests go through Nym.</p>
          <button type="button" className="asSmallButton" onClick={() => location.reload()}>
            Reload now
          </button>
        </div>
      )}
      {saved && !editing ? (
        <div className="abForm">
          <button type="button" className="asSmallButton" onClick={() => (setEditing(true), setResult(null))}>
            Change
          </button>
          <button type="button" className="asSmallButton" onClick={() => (setOwnRpcUrl(null), setResult(null))}>
            Remove
          </button>
        </div>
      ) : (
        // The address book's add form layout: the URL on its own line, the buttons together below it, so a narrow
        // screen doesn't wrap Cancel alone onto a line of its own.
        <form
          className="abForm abNew"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <input
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://bnb-testnet.g.alchemy.com/v2/your-key"
            aria-label="Your own RPC URL"
            aria-invalid={!!problem}
            value={url}
            onChange={(e) => (setUrl(e.target.value), setResult(null))}
          />
          {problem && <p className="asError">{problem}</p>}
          <span className="abButtons">
            <button type="button" className="asSmallButton" disabled={!typed || !!problem || testing} onClick={() => void test()}>
              {testing ? "Testing…" : "Test"}
            </button>
            <button type="submit" className="asSmallButton dark" disabled={!typed || !!problem || testing}>
              Save
            </button>
            {saved && (
              <button type="button" className="asSmallButton" onClick={() => (setEditing(false), setUrl(""), setResult(null))}>
                Cancel
              </button>
            )}
          </span>
        </form>
      )}
      {result && "ok" in result && <p className={result.ok ? "abNote" : "asError"}>{result.text}</p>}
    </div>
  );
}

export default function AccountSettingsDialog({ account, close, changed }: { account: Account; close: () => void; changed: () => void }) {
  const source = sourceOf(account);
  const isSub = source?.kind === "sub-wallet";
  const address = source?.address ?? account.address;
  const { settings, spent, save } = useAccountSettings(address);
  const [name, setName] = useState(account.name);
  const [renameError, setRenameError] = useState("");
  // The account as its card (Objects.tsx): turned over, it shows the full address and its QR code.
  const [flipped, setFlipped] = useState(false);
  const app = isSub && source?.protocol && source.protocol !== "other" ? source.protocol : undefined;
  const appName = app ? appNameOf(app) : undefined;

  async function rename() {
    if (!isSub || source?.subWallet === undefined || !name.trim() || name.trim() === account.name) return;
    try {
      const snap = await getSnap();
      await snap.subWallets.rename(source.subWallet, name.trim());
      changed();
    } catch (e) {
      setRenameError(plain(e));
    }
  }

  return (
    <Dialog title="Account settings" close={close} className="asDialog">
      <div className="asCardStage" aria-hidden>
        <AccountCard
          name={isSub ? name.trim() || account.name : account.name}
          app={isSub ? (appName ? `Used in ${appName}` : "Account") : "Private balance"}
          logo={app && hasAppImage(app) ? <AppImage id={app} name={account.name} size={28} /> : undefined}
          value={usd(total(account))}
          address={shortAddress(address)}
          fullAddress={address}
          color={isSub ? accountColor(source?.subWallet ?? 0) : "berry"}
          flipped={flipped}
          qr={<Qr text={address} size={78} label={`QR code of ${account.name}'s address`} />}
          back={isSub ? "Funded privately through the relay. Send only BNB Chain tokens here." : "Your main address. Send only BNB Chain tokens here."}
          onClick={() => setFlipped((f) => !f)}
        />
      </div>
      <div className="asHead">
        <span className="asHeadText">
          {isSub ? (
            <input
              className="asName"
              value={name}
              aria-label="Account name"
              onChange={(e) => setName(e.target.value)}
              onBlur={rename}
              onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            />
          ) : (
            <strong className="asName">{account.name}</strong>
          )}
          <small>
            {isSub
              ? `Account ${(source?.subWallet ?? 0) + 1} · from your recovery phrase · no direct transfer from your main account`
              : "Your private balance and the root of every account"}
          </small>
        </span>
      </div>
      <div className="asAddressRow">
        <CopyAddress account={account} className="asAddress" />
        <button type="button" className="key sm" aria-pressed={flipped} title="Show the address and its QR code on the card" onClick={() => setFlipped((f) => !f)}>
          <RefreshCw size={15} aria-hidden /> Flip
        </button>
      </div>
      {renameError && <p className="asError">{renameError}</p>}

      <Section title="Spending limits" note="Checked on this device before anything is signed.">
        {isSub ? (
          <>
            <Limit
              label="Most it can hold"
              hint="A protocol can only reach what's in here"
              value={settings.maxBalance}
              fallback={1000}
              onChange={(maxBalance) => save({ maxBalance })}
            />
            <Limit
              label="Most moved in per day"
              hint="From your private balance, through the relay"
              value={settings.perDay}
              fallback={500}
              extra={`${usd(spent)} today`}
              onChange={(perDay) => save({ perDay })}
            />
          </>
        ) : (
          <>
            <Limit
              label="Per transaction"
              hint="A send, a paid request, or money moved into an account"
              value={settings.perTransaction}
              fallback={500}
              onChange={(perTransaction) => save({ perTransaction })}
            />
            <Limit
              label="Per day"
              hint="Private sends, paid requests and money moved into accounts"
              value={settings.perDay}
              fallback={2000}
              extra={`${usd(spent)} today`}
              onChange={(perDay) => save({ perDay })}
            />
          </>
        )}
      </Section>

      {isSub && source?.subWallet !== undefined ? <SubSections index={source.subWallet} settings={settings} save={save} close={close} /> : <MainSections settings={settings} save={save} address={address} />}

      <Section title="Alerts" note="Shown on Home, and as browser notifications if you allow them.">
        <Switch
          on={settings.alerts}
          label={isSub ? "When a position here nears liquidation" : "When a position nears liquidation or protection acts"}
          onChange={(alerts) => {
            save({ alerts });
            if (alerts) void requestAlertPermission();
          }}
        />
      </Section>

      {(isSub ? source?.subWallet !== undefined : source?.kind === "main") && (
        <PrivateKey isSub={isSub} account={isSub ? { kind: "subWallet", index: source!.subWallet! } : { kind: "main" }} />
      )}
    </Dialog>
  );
}
