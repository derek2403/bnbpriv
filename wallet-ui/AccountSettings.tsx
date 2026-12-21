"use client";
// One account's settings, opened from its gear on the Profile page. Every account has spending limits and alerts.
// The main account adds read access for an accountant and its one-time receive addresses; a sub-wallet adds its
// name, what it holds, the approvals it has given and its secret rules.
import { useEffect, useState } from "react";
import { formatAmount, WrongPasscodeError, type AccessGrant, type Approval, type ReceiveAddress, type SubWallet, type SubWalletRule } from "@snap/utils/mock";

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

function MainSections({ settings, save }: { settings: AccountSettings; save: (p: Partial<AccountSettings>) => void }) {
  const [grants, setGrants] = useState<AccessGrant[] | null | undefined>(null);
  const [receives, setReceives] = useState<ReceiveAddress[] | null>(null);
  const [viewer, setViewer] = useState("");
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function load() {
    const snap = await getSnap();
    // Read access isn't live on testnet yet: its section hides rather than breaking the panel.
    const [g, r] = await Promise.allSettled([snap.access.list(), snap.payments.receiveAddresses()]);
    setGrants(g.status === "fulfilled" ? g.value : undefined);
    if (r.status === "fulfilled") setReceives(r.value);
    else throw r.reason;
  }
  useEffect(() => {
    load().catch((e) => setError(plain(e)));
  }, []);

  async function grant(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (!/^0x[0-9a-fA-F]{40}$/.test(viewer.trim())) return setError("Enter the accountant's full 0x address");
    setBusy(true);
    try {
      const snap = await getSnap();
      await snap.access.grant(viewer.trim() as `0x${string}`, days, "Accountant");
      setViewer("");
      await load();
    } catch (err) {
      setError(plain(err));
    } finally {
      setBusy(false);
    }
  }
  async function revoke(address: `0x${string}`) {
    setError("");
    try {
      const snap = await getSnap();
      await snap.access.revoke(address);
      await load();
    } catch (err) {
      setError(plain(err));
    }
  }

  return (
    <>
      {grants !== undefined && (
      <Section title="Read access" note="Let an accountant see your balances and activity until a date you choose. They can't move anything.">
        {grants?.map((g) => (
          <div className="asItem" key={g.viewer}>
            <span className="asItemText">
              <strong>{g.label ?? "Viewer"}</strong>
              <small>
                {shortAddress(g.viewer)} · until {date(g.until)}
              </small>
            </span>
            <button className="asSmallButton" onClick={() => revoke(g.viewer)}>
              Revoke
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
          <button type="submit" className="asSmallButton dark" disabled={busy || !viewer.trim()}>
            {busy ? "Giving…" : "Give access"}
          </button>
        </form>
      </Section>
      )}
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

  async function load() {
    const snap = await getSnap();
    // Approvals aren't live on testnet yet: the section hides rather than breaking the panel.
    const [list, a] = await Promise.all([snap.subWallets.list(), snap.subWallets.approvals(index).catch(() => undefined)]);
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
    setError("");
    try {
      const snap = await getSnap();
      await snap.subWallets.revokeApproval(index, a.token, a.spender);
      setApprovals((list) => list?.filter((x) => !(x.token === a.token && x.spender === a.spender)) ?? null);
    } catch (e) {
      setError(plain(e));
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
      <Section title="Approvals" note="What this sub-wallet has allowed a protocol to spend.">
        {approvals && !approvals.length && <p className="asEmpty">None.</p>}
        {approvals?.map((a) => (
          <div className="asItem" key={`${a.token}-${a.spender}`}>
            <span className="asItemText">
              <strong>{a.spenderName ?? shortAddress(a.spender)}</strong>
              <small>
                {a.tokenSymbol} · {a.allowance === null ? "Unlimited" : formatAmount(a.allowance)}
              </small>
            </span>
            <button className="asSmallButton" onClick={() => revoke(a)}>
              Revoke
            </button>
          </div>
        ))}
      </Section>
      )}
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

      {isSub && source?.subWallet !== undefined ? <SubSections index={source.subWallet} settings={settings} save={save} changed={changed} /> : <MainSections settings={settings} save={save} />}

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
