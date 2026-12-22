"use client";
// One account's settings, opened from its gear on the Profile page. Every account has spending limits and alerts.
// The main account adds read access for an accountant (and, for an accountant, accounts shared with this wallet),
// what anyone can see of it, and its one-time receive addresses; a sub-wallet adds its name, what it holds, the
// approvals it has given, what anyone can see of it and its secret rules.
import { useEffect, useState } from "react";
import {
  ASSETS,
  formatAmount,
  WrongPasscodeError,
  type AccessGrant,
  type ActivityItem,
  type Approval,
  type Progress,
  type PublicView,
  type ReceiveAddress,
  type SharedAccount,
  type SubWallet,
  type SubWalletRule,
} from "@snap/utils/mock";

import CopyAddress from "./CopyAddress";
import type { Account } from "./data";
import { usd } from "./data";
import Dialog from "./Dialog";
import { AppImage, hasAppImage } from "./Icons";
import { useAccountSettings, type AccountSettings } from "./limits";
import { mask, useHideBalances } from "./privacy";
import { requestAlertPermission, useProtection } from "./protection";
import { getSnap, sourceOf } from "./snap";

const plain = (e: unknown) => (e instanceof Error && e.message ? e.message : "Something went wrong. Try again.");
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
            <strong>{t.description}</strong>
            <small>
              {t.counterparty && !/^0x0{40}$/i.test(t.counterparty) ? `${shortAddress(t.counterparty)} · ` : ""}
              {date(t.at)}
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
 * transfers with the amounts hidden, except where the chain shows them (shielding and unshielding). Read on request,
 * since each read goes through the mixnet.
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
          ? "Anyone can look this sub-wallet up on-chain. Funded through the relay, it shows no direct transfer from your main account."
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
                    <span className="asValue">{mask(hidden, formatAmount(b.amount, ASSETS[b.asset].decimals, 4))}</span>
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
      <button className="asWide" disabled={loading} onClick={load}>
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
            className="asSmallButton"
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
        <button type="submit" className="asSmallButton dark" disabled={!!working || !owner.trim()}>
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
      <span className={`dkSwitch ${on ? "on" : ""}`} aria-hidden />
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
        <button className={`dkSwitch ${on ? "on" : ""}`} role="switch" aria-checked={on} aria-label={`${label} limit`} onClick={() => onChange(on ? null : fallback)} />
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
 * needs that protocol's own close action: those are set from the position in its app.
 */
function Protection({ settings, save, isSub }: { settings: AccountSettings; save: (p: Partial<AccountSettings>) => void; isSub?: boolean }) {
  const watcher = useProtection();
  if (isSub) return <p className="asEmpty">Automatic liquidation protection covers SNAP! perps on your main account.</p>;
  return (
    <>
        <Switch on={settings.protection} label="Liquidation protection" onChange={(protection) => save({ protection })} />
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
            stop-loss where its health would be {settings.protectAt.toFixed(1)}, and the keeper closes it there. Stops it sets stay until you
            change them.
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
    if (!isAddress(viewer)) return setAccessError("Enter the accountant's full 0x address");
    setBusy({ what: "grant", text: "Starting…" });
    try {
      const snap = await getSnap();
      await snap.access.grant(viewer.trim() as `0x${string}`, days, "Accountant", { onProgress: (p) => setBusy({ what: "grant", text: stepText(p) }) });
      setViewer("");
      setNotice("Access given. It can take a few minutes before they can read it.");
      await loadGrants();
    } catch (err) {
      setAccessError(plain(err));
    } finally {
      setBusy(null);
    }
  }
  async function revoke(who: `0x${string}`) {
    setAccessError("");
    setNotice("");
    setBusy({ what: who, text: "Starting…" });
    try {
      const snap = await getSnap();
      await snap.access.revoke(who, { onProgress: (p) => setBusy({ what: who, text: stepText(p) }) });
      setNotice("Access ended.");
      await loadGrants();
    } catch (err) {
      setAccessError(plain(err));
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
              </small>
            </span>
            <button className="asSmallButton" disabled={!!busy} onClick={() => revoke(g.viewer)}>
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
          <button type="submit" className="asSmallButton dark" disabled={!!busy || !viewer.trim()}>
            {busy?.what === "grant" ? "Giving…" : "Give access"}
          </button>
        </form>
        {busy && <p className="asNote">{busy.text}</p>}
        <p className="asNote">
          Giving and ending access are public on-chain: anyone can see that your address shared with theirs, and until when, but not what
          they see. The list shows access given from this device.
        </p>
        {notice && <p className="asNote">{notice}</p>}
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

function SubSections({ index, settings, save, changed }: { index: number; settings: AccountSettings; save: (p: Partial<AccountSettings>) => void; changed: () => void }) {
  const { hidden } = useHideBalances();
  const [wallet, setWallet] = useState<SubWallet | null>(null);
  const [approvals, setApprovals] = useState<Approval[] | null | undefined>(null);
  const [rules, setRules] = useState<SubWalletRule[] | null | undefined>(undefined);
  const [working, setWorking] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [revoking, setRevoking] = useState<{ id: string; text: string } | null>(null);
  const [approvalError, setApprovalError] = useState("");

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

  const usdc = wallet?.balances.find((b) => b.asset === "USDC")?.amount ?? 0n;

  async function giveBack() {
    setError("");
    setNotice("");
    setWorking("Starting");
    try {
      const snap = await getSnap();
      await snap.subWallets.returnFunds(index, "USDC", { onProgress: (p) => setWorking(p.detail ?? p.step) });
      setNotice("On its way back to your private balance through the relay. It arrives once the batch clears.");
      changed();
      await load();
    } catch (e) {
      setError(plain(e));
    } finally {
      setWorking("");
    }
  }
  async function revoke(a: Approval) {
    setApprovalError("");
    const id = `${a.token}-${a.spender}`;
    setRevoking({ id, text: "Starting…" });
    try {
      const snap = await getSnap();
      await snap.subWallets.revokeApproval(index, a.token, a.spender, { onProgress: (p) => setRevoking({ id, text: stepText(p) }) });
      setApprovals((list) => list?.filter((x) => !(x.token === a.token && x.spender === a.spender)) ?? null);
    } catch (e) {
      setApprovalError(plain(e));
    } finally {
      setRevoking(null);
    }
  }
  async function cancel(rule: SubWalletRule) {
    setError("");
    try {
      const snap = await getSnap();
      await snap.subWallets.cancelRule?.(index, rule.ruleId);
      await load();
    } catch (e) {
      setError(plain(e));
    }
  }

  return (
    <>
      <Section title="Holdings">
        {wallet?.balances.filter((b) => b.amount > 0n).map((b) => (
          <div className="asItem" key={b.asset}>
            <span className="asItemText">
              <strong>{b.asset}</strong>
              <small>{mask(hidden, formatAmount(b.amount))}</small>
            </span>
            <span className="asValue">{mask(hidden, usd(b.usd ?? 0))}</span>
          </div>
        ))}
        {wallet && !wallet.balances.some((b) => b.amount > 0n) && <p className="asEmpty">Empty. Fund it from its app.</p>}
        {wallet && (
          <div className="asItem">
            <span className="asItemText">
              <strong>Gas</strong>
              <small>BNB for fees, sent through the relay with its funds</small>
            </span>
            <span className="asValue">{mask(hidden, `${formatAmount(wallet.gas, 18, 4)} BNB`)}</span>
          </div>
        )}
        <button className="asWide" disabled={!!working || usdc === 0n} onClick={giveBack}>
          {working ? `${working[0]!.toUpperCase()}${working.slice(1)}…` : "Return USDC to private balance"}
        </button>
        {notice && <p className="asNote">{notice}</p>}
      </Section>
      {approvals !== undefined && (
      <Section
        title="Approvals"
        note="What this sub-wallet lets an app or contract take from it. Revoking is a transaction from the sub-wallet, paid with its BNB."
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
            <button className="asSmallButton" disabled={!!revoking} onClick={() => revoke(a)}>
              {revoking?.id === `${a.token}-${a.spender}` ? "Revoking…" : "Revoke"}
            </button>
          </div>
        ))}
        {revoking && <p className="asNote">{revoking.text}</p>}
        {approvalError && <p className="asError">{approvalError}</p>}
      </Section>
      )}
      {wallet && <PublicViewSection address={wallet.address} isSub />}
      <Section title="Secret rules" note="The keeper only learns when to act, never your numbers.">
        <Protection settings={settings} save={save} isSub />
        <div className="asSub">
          <strong>Stop-losses</strong>
          {rules === undefined ? null : rules === null || !rules.length ? (
            <p className="asEmpty">None yet. Set one from a position in its app.</p>
          ) : (
            rules.map((r) => (
              <div className="asItem" key={String(r.ruleId)}>
                <span className="asItemText">
                  <strong>Rule {String(r.ruleId)}</strong>
                  <small>
                    Market {r.marketId} · {r.below ? "at or below" : "at or above"} {mask(hidden, `$${r.price}`)}
                  </small>
                </span>
                <button className="asSmallButton" onClick={() => cancel(r)}>
                  Cancel
                </button>
              </div>
            ))
          )}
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
          ? "Opens just this sub-wallet in another wallet, like MetaMask. Your other accounts stay out of it."
          : "Opens just your main account in another wallet. Sub-wallets have their own keys; your recovery phrase restores them all."
      }
    >
      {key ? (
        <>
          <code className="asKey">{key}</code>
          <p className="asWarn">Anyone with this key controls this account. Never share it or paste it into a website.</p>
          <div className="asKeyActions">
            <button
              className="asSmallButton"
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
            <button className="asSmallButton" onClick={() => setKey("")}>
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
          <button type="submit" className="asSmallButton dark" disabled={!passcode}>
            Show key
          </button>
        </form>
      ) : (
        <button className="asWide" onClick={() => setAsking(true)}>
          Show private key
        </button>
      )}
      {error && <p className="asError">{error}</p>}
    </Section>
  );
}

export default function AccountSettingsDialog({ account, close, changed }: { account: Account; close: () => void; changed: () => void }) {
  const source = sourceOf(account);
  const isSub = source?.kind === "sub-wallet";
  const address = source?.address ?? account.address;
  const { settings, spent, save } = useAccountSettings(address);
  const [name, setName] = useState(account.name);
  const [renameError, setRenameError] = useState("");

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
    <Dialog title="Account settings" close={close}>
      <div className="asHead">
        {isSub && source?.protocol && hasAppImage(source.protocol) ? (
          <AppImage id={source.protocol} name={account.name} size={48} />
        ) : (
          <span className="dkAvatar asAvatar">{account.name[0]}</span>
        )}
        <span className="asHeadText">
          {isSub ? (
            <input
              className="asName"
              value={name}
              aria-label="Sub-wallet name"
              onChange={(e) => setName(e.target.value)}
              onBlur={rename}
              onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            />
          ) : (
            <strong className="asName">{account.name}</strong>
          )}
          <small>
            {isSub
              ? `Sub-wallet ${(source?.subWallet ?? 0) + 1} · from your recovery phrase · not linked to you on-chain`
              : "Your private balance and the root of every sub-wallet"}
          </small>
        </span>
      </div>
      <CopyAddress account={account} className="asAddress" />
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
              hint="A send, or money moved into a sub-wallet"
              value={settings.perTransaction}
              fallback={500}
              onChange={(perTransaction) => save({ perTransaction })}
            />
            <Limit
              label="Per day"
              hint="Everything that leaves your private balance"
              value={settings.perDay}
              fallback={2000}
              extra={`${usd(spent)} today`}
              onChange={(perDay) => save({ perDay })}
            />
          </>
        )}
      </Section>

      {isSub && source?.subWallet !== undefined ? <SubSections index={source.subWallet} settings={settings} save={save} changed={changed} /> : <MainSections settings={settings} save={save} address={address} />}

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
