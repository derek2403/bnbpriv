"use client";
// Website connections in the extension's side panel: the sheet that asks the user about each website request
// (connect, sign a message, sign data, send a transaction), and the list of connected sites with Disconnect.
// Mounted once inside the unlocked wallet (Wallet.tsx); renders nothing outside the extension.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AlertTriangle, Check, Copy, Globe, Link2, LoaderCircle, X } from "lucide-react";
import { contractName, type DappConnection, type DappFeeEstimate } from "@snap/utils/mock";

import { useAccountList } from "../accountStore";
import { autoGasEnabled } from "../gas";
import { subscribeNetworkMode } from "../nym/mode";
import { accountVia, coreMode, fetchVia, getSnap, RPC_URL } from "../snap";
import { approve, disconnect, getServerState, getState, inExtension, reject, startBridge, subscribe, type Ask } from "./bridge";
import { CHAIN_NAME } from "./protocol";
import TxLink from "../TxLink";

const useBridge = () => useSyncExternalStore(subscribe, getState, getServerState);

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const hostOf = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};
/** Plain http, except on this computer: anyone on the network could change what the page asks. */
const insecure = (origin: string) => origin.startsWith("http:") && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);

/** wei → "0.0123" BNB, at most 6 decimals, never shown as 0 when it isn't. */
export function formatBnb(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, "0").slice(0, 6).replace(/0+$/, "");
  if (whole === 0n && !frac && wei > 0n) return "< 0.000001";
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** personal_sign's message as a person reads it: the text its bytes spell, else the hex as sent. */
export function readableMessage(message: string): { text: string; readable: boolean } {
  if (!/^0x([0-9a-fA-F]{2})*$/.test(message)) return { text: message, readable: true };
  try {
    const bytes = new Uint8Array((message.slice(2).match(/../g) ?? []).map((h) => parseInt(h, 16)));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // eslint-disable-next-line no-control-regex
    if (text && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return { text, readable: true };
  } catch {}
  return { text: message, readable: false };
}

function Site({ origin }: { origin: string }) {
  return (
    <div className="cnSite">
      <span className="cnSiteIcon" aria-hidden>
        <Globe size={20} />
      </span>
      <span className="cnSiteText">
        <strong>{hostOf(origin)}</strong>
        <small>{origin}</small>
      </span>
      {insecure(origin) && <span className="chip danger cnTag">Not secure</span>}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="cnRow">
      <span>{label}</span>
      <span>{children}</span>
    </div>
  );
}

/** The site's account: its name (when the core gives one) and short address. */
const accountText = (c: DappConnection) => (c.label ? `${c.label} · ${short(c.address)}` : short(c.address));

function SubWalletRow({ connection }: { connection?: DappConnection }) {
  return (
    <Row label="Account">
      {connection ? (
        <span className="cnMono" title={connection.address}>
          {accountText(connection)}
        </span>
      ) : (
        "A new one, made for this site"
      )}
    </Row>
  );
}

/** "new": a new account for the site; a number: that account (SubWallet.index). */
export type AccountChoice = "new" | number;

/**
 * What a connect passes to the core: the account picked, or "new" when the site already had one and the user chose a
 * new one (without it the core would hand back the site's existing account). A first connect leaves it to the core,
 * which makes the site its own account.
 */
const connectChoice = (ask: Ask, choice: AccountChoice): number | "new" | undefined =>
  ask.kind !== "connect" ? undefined : choice !== "new" ? choice : ask.connection ? "new" : undefined;

/**
 * Which account the site sees: the one it had before (if any), a new one made for it (the default for a new site),
 * or any of the user's accounts.
 */
function AccountSelect({ connection, choice, choose }: { connection?: DappConnection; choice: AccountChoice; choose: (c: AccountChoice) => void }) {
  const { accounts } = useAccountList();
  // Its own account, a new one, then the user's own accounts (other sites' accounts stay with their sites).
  const others = (accounts ?? []).filter((a) => a.index !== connection?.subWallet && a.protocol !== "other");
  return (
    <>
      <div className="cnRow">
        <label htmlFor="cn-account">Account</label>
        <select id="cn-account" className="cnSelect" value={String(choice)} onChange={(e) => choose(e.target.value === "new" ? "new" : Number(e.target.value))}>
          {connection && <option value={connection.subWallet}>{accountText(connection)}</option>}
          <option value="new">A new account for this site</option>
          {others.map((a) => (
            <option key={a.index} value={a.index}>
              {a.label} · {short(a.address)}
            </option>
          ))}
        </select>
      </div>
      <p className="cnNote">Using the same account here and in other apps links that activity together.</p>
    </>
  );
}

/** Whether an account's requests go through the Nym mixnet right now (Balanced, Maximum; never Fast or demo). */
const useAccountNym = () => useSyncExternalStore(subscribeNetworkMode, () => accountVia() === "nym", () => false);

/**
 * Whether the account runs code (it does once SNAP! has sent one sponsored transaction for it: EIP-7702 delegation to
 * SnapSubAccount, which has no ERC-1271 isValidSignature). Read once per address, through the account's route; live
 * only (demo mode asks no RPC).
 */
const codeChecks = new Map<string, Promise<boolean>>();
function useDelegated(address?: string): boolean {
  const [yes, setYes] = useState(false);
  useEffect(() => {
    if (!address || coreMode() !== "live") return;
    const key = address.toLowerCase();
    let p = codeChecks.get(key);
    if (!p) {
      p = fetchVia("account")(RPC_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [address, "latest"] }),
      })
        .then((r) => r.json() as Promise<{ result?: string }>)
        .then((j) => !!j.result && j.result !== "0x");
      p.catch(() => codeChecks.delete(key));
      codeChecks.set(key, p);
    }
    let live = true;
    void p.then((v) => live && setYes(v), () => undefined);
    return () => {
      live = false;
    };
  }, [address]);
  return yes;
}

/** On the sign sheets: a delegated account's signature may be refused by sites that check smart-account signatures. */
function DelegatedNote({ connection }: { connection?: DappConnection }) {
  const delegated = useDelegated(connection?.address);
  if (!delegated) return null;
  return (
    <p className="cnNote cnWarn">
      <AlertTriangle size={16} aria-hidden /> This account runs SNAP!&apos;s account code since its first transaction. Some sites that check
      smart-account signatures (ERC-1271, like Predict.fun&apos;s new markets) won&apos;t accept its signatures; sites that check signatures the
      usual way still do. Use a fresh account for those.
    </p>
  );
}

function ConnectBody({ ask, choice, choose }: { ask: Ask; choice: AccountChoice; choose: (c: AccountChoice) => void }) {
  const nym = useAccountNym();
  return (
    <>
      <AccountSelect connection={ask.connection} choice={choice} choose={choose} />
      <Row label="Network">{CHAIN_NAME}</Row>
      <ul className="cnPoints">
        <li>The site sees only this account&apos;s address, never your main account or your private balance.</li>
        <li>It can ask to sign or send from the account. You approve each request here.</li>
        <li>
          To send from it, add BNB or USDC to it on the Accounts page. Money reaches the account through the relay, so the
          chain shows no direct transfer from your main account; sending to it from another address of yours would link the
          two. What the site does with it is public on the chain, like any address.
        </li>
        <li>
          The site itself loads as usual and sees your IP address.{" "}
          {nym ? "The wallet's requests about this account go through the private network." : "The wallet's own requests go out directly too."}
        </li>
      </ul>
      <DelegatedNote connection={ask.connection} />
    </>
  );
}

function SignBody({ ask }: { ask: Ask }) {
  const { text, readable } = readableMessage(ask.message ?? "");
  return (
    <>
      <SubWalletRow connection={ask.connection} />
      <span className="cnLabel">Message</span>
      <pre className="cnText">{text}</pre>
      {!readable && <p className="cnNote">This message isn&apos;t readable text.</p>}
      <p className="cnNote">Signing sends nothing, but it proves you control this account. Sign only messages you expect.</p>
      <DelegatedNote connection={ask.connection} />
    </>
  );
}

/**
 * An address in full (a shortened one is easy to fake with a look-alike), named when SNAP! knows it. The account
 * itself is called out: it runs SNAP!'s own account code once delegated, so a site's request to it can move its money.
 */
function ContractName({ address, self }: { address: string; self?: string }) {
  const name = self && address.toLowerCase() === self.toLowerCase() ? "this account itself" : contractName(address);
  return (
    <>
      {address}
      {name ? ` (${name})` : ""}
    </>
  );
}

function TypedBody({ ask }: { ask: Ask }) {
  let parsed: { domain?: { name?: string; verifyingContract?: string }; primaryType?: string; message?: unknown } = {};
  try {
    // Only text fields are shown as text: the site wrote this JSON, and an object there would break the screen.
    const raw = JSON.parse(ask.message ?? "{}") as { domain?: Record<string, unknown>; primaryType?: unknown; message?: unknown } | null;
    const text = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : undefined);
    if (raw && typeof raw === "object") {
      parsed = {
        domain: { name: text(raw.domain?.name), verifyingContract: text(raw.domain?.verifyingContract) },
        primaryType: text(raw.primaryType),
        message: raw.message,
      };
    }
  } catch {}
  return (
    <>
      <SubWalletRow connection={ask.connection} />
      {parsed.domain?.name && <Row label="For">{parsed.domain.name}</Row>}
      {parsed.domain?.verifyingContract && (
        <Row label="Contract">
          <span className="cnMono">
            <ContractName address={parsed.domain.verifyingContract} self={ask.connection?.address} />
          </span>
        </Row>
      )}
      {parsed.primaryType && <Row label="Type">{parsed.primaryType}</Row>}
      <span className="cnLabel">Data</span>
      <pre className="cnText">{JSON.stringify(parsed.message ?? ask.message, null, 2)}</pre>
      <p className="cnNote cnWarn">
        <AlertTriangle size={16} aria-hidden /> Signed data like this can let a contract spend the account&apos;s tokens. Sign only if
        you trust this site.
      </p>
      <DelegatedNote connection={ask.connection} />
    </>
  );
}

function SendBody({ ask, estimate }: { ask: Ask; estimate: DappFeeEstimate | null | Error }) {
  const tx = ask.tx ?? {};
  const value = (() => {
    try {
      return tx.value ? BigInt(tx.value) : 0n;
    } catch {
      return 0n;
    }
  })();
  const data = tx.data && tx.data !== "0x" ? tx.data : undefined;
  const bytes = data ? (data.length - 2) / 2 : 0;
  const est = estimate instanceof Error ? undefined : estimate;
  // Too little BNB to send it itself: SNAP! sends it as a sponsored transaction (est.networkFee says who pays). No fee
  // back means no one could pay it (its USDC, WBNB, BNB or the gas account): BNB is only one way. The amount itself
  // is another matter: the gas account never pays value, so BNB sent with the call must be at the account.
  const nym = useAccountNym();
  const sponsored = est?.networkFee;
  const shortValue = !!est && !est.error && est.balance < value;
  const noPayer = !!est && !est.error && !sponsored && !shortValue && est.balance < value + est.fee;
  return (
    <>
      <SubWalletRow connection={ask.connection} />
      <Row label="To">
        {tx.to ? (
          // In full: a shortened recipient is easy to fake with a look-alike address. A contract SNAP! knows is named.
          <span className="cnMono">
            <ContractName address={tx.to} self={ask.connection?.address} />
          </span>
        ) : (
          "Creates a new contract"
        )}
      </Row>
      <Row label="Amount">{formatBnb(value)} BNB</Row>
      <Row label="Data">{data ? `${bytes} bytes${bytes >= 4 ? ` · function ${data.slice(0, 10)}` : ""}` : "None"}</Row>
      <Row label="Network fee">
        {estimate === null ? (
          <span className="cnMuted">Estimating…</span>
        ) : estimate instanceof Error ? (
          <span className="cnMuted">Couldn&apos;t estimate</span>
        ) : est?.error ? (
          <span className="cnMuted">Unknown</span>
        ) : sponsored ? (
          sponsored.text
        ) : (
          `about ${formatBnb(est!.fee)} BNB`
        )}
      </Row>
      {sponsored && <p className="cnNote">{sponsored.detail}</p>}
      {est && !sponsored && <Row label="Account has">{formatBnb(est.balance)} BNB</Row>}
      {est?.error && (
        <p className="cnNote cnWarn">
          <AlertTriangle size={16} aria-hidden /> The network says this would fail: {est.error}
        </p>
      )}
      {shortValue && (
        <p className="cnNote cnWarn">
          <AlertTriangle size={16} aria-hidden /> The account doesn&apos;t have enough BNB for this amount. Add BNB to it on the Accounts page
          first.
        </p>
      )}
      {noPayer && (
        <p className="cnNote cnWarn">
          <AlertTriangle size={16} aria-hidden /> The account can&apos;t pay this network fee: add USDC or BNB to it on the Accounts page, or{" "}
          {autoGasEnabled() ? "let your gas account pay (top it up in Profile)" : "turn on Cover network fees automatically in Profile"}.
        </p>
      )}
      <p className="cnNote">
        {nym ? "The transaction goes out through the private network, so it can take a little longer than usual." : "The transaction goes out directly."}
      </p>
    </>
  );
}

/**
 * How long a sheet's approve button stays off after the sheet appears. Requests come one after another in the same
 * place: without the pause, the second click of a double click on "Sign" would approve whatever the site queued next.
 */
const ARM_MS = 800;

const TITLE: Record<Ask["kind"], string> = { connect: "Connect to this site?", sign: "Sign a message", typed: "Sign data", send: "Send a transaction" };
const APPROVE: Record<Ask["kind"], string> = { connect: "Connect", sign: "Sign", typed: "Sign", send: "Send" };
const WORKING: Record<Ask["kind"], string> = { connect: "Connecting", sign: "Signing", typed: "Signing", send: "Preparing" };

function Sheet({ ask, position, total }: { ask: Ask; position: number; total: number }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [estimate, setEstimate] = useState<DappFeeEstimate | null | Error>(null);
  const [armed, setArmed] = useState(false);
  // Connect: the account the site will see (its earlier one, else a new one made for it).
  const [choice, setChoice] = useState<AccountChoice>(() => ask.connection?.subWallet ?? "new");
  useEffect(() => {
    const t = setTimeout(() => setArmed(true), ARM_MS);
    ref.current?.showModal();
    return () => clearTimeout(t);
  }, []);
  // The fee and the account's BNB: one batched read through the mixnet, a few seconds.
  useEffect(() => {
    if (ask.kind !== "send" || !ask.connection || !ask.tx) return;
    let live = true;
    void getSnap()
      .then((s) => s.dapps!.signer(ask.connection!.subWallet).estimate(ask.tx!))
      .then(
        (e) => live && setEstimate(e),
        (e: unknown) => live && setEstimate(e instanceof Error ? e : new Error(String(e))),
      );
    return () => {
      live = false;
    };
  }, [ask.kind, ask.connection, ask.tx]);
  const working = ask.status === "working";
  const failed = ask.status === "failed";
  return (
    <dialog
      ref={ref}
      className="cnSheet"
      aria-label={TITLE[ask.kind]}
      onCancel={(e) => {
        e.preventDefault();
        if (!working) reject(ask.id);
      }}
    >
      <span className="sheetGrab" aria-hidden />
      <article>
        <div className="dialogTitle">
          <h2>{TITLE[ask.kind]}</h2>
          {total > 1 && <span className="cnCount">{`${position} of ${total}`}</span>}
          {/* Closing the sheet rejects the request, as Escape does (a failed one has its own Close key below). */}
          {!failed && (
            <button className="key icon sm round" aria-label="Close" disabled={working} onClick={() => reject(ask.id)}>
              <X size={18} />
            </button>
          )}
        </div>
        <Site origin={ask.origin} />
        <div className="cnBody">
          {ask.kind === "connect" && <ConnectBody ask={ask} choice={choice} choose={setChoice} />}
          {ask.kind === "sign" && <SignBody ask={ask} />}
          {ask.kind === "typed" && <TypedBody ask={ask} />}
          {ask.kind === "send" && <SendBody ask={ask} estimate={estimate} />}
        </div>
        {failed && (
          <p className="cnError" role="alert">
            {ask.error}
            <TxLink hash={ask.hash} before=" " />
          </p>
        )}
        {working && (
          <p className="cnProgress" aria-live="polite">
            <LoaderCircle size={18} className="cnSpin" aria-hidden /> {ask.progress ?? WORKING[ask.kind]}…
            <TxLink hash={ask.hash} label="Sent: view it on BscScan" before=" " />
          </p>
        )}
        <div className="cnButtons">
          {failed ? (
            <button className="key primary cnPrimary" onClick={() => reject(ask.id)}>
              Close
            </button>
          ) : (
            <>
              <button className="key cnSecondary" onClick={() => reject(ask.id)} disabled={working}>
                Reject
              </button>
              <button
                className="key primary cnPrimary armKey"
                onClick={() => void approve(ask.id, connectChoice(ask, choice))}
                disabled={working || !armed}
                data-arming={!working && !armed ? "" : undefined}
              >
                {APPROVE[ask.kind]}
              </button>
            </>
          )}
        </div>
      </article>
    </dialog>
  );
}

/** An account's address, short; a click copies it in full. */
function CopyAddress({ address, label }: { address: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="cnCopy cnMono"
      title={address}
      aria-label={`Copy address ${address}`}
      onClick={() => {
        void navigator.clipboard.writeText(address).then(
          () => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1400);
          },
          () => {},
        );
      }}
    >
      {copied ? "Copied" : label ? `${label} · ${short(address)}` : short(address)} {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
    </button>
  );
}

/** Every website connected to an account, with Disconnect. Usable anywhere (e.g. in Profile). */
export function ConnectedSites({ connections }: { connections: DappConnection[] }) {
  const [busy, setBusy] = useState("");
  if (!connections.length) return <p className="cnNote">No websites are connected.</p>;
  return (
    <ul className="cnSites">
      {connections.map((c) => (
        <li key={c.origin}>
          <span className="cnSiteText">
            <strong>{hostOf(c.origin)}</strong>
            <small>
              Account <CopyAddress address={c.address} label={c.label} />
            </small>
          </span>
          <button
            className="key sm cnSmall"
            disabled={busy === c.origin}
            onClick={() => {
              setBusy(c.origin);
              void disconnect(c.origin).finally(() => setBusy(""));
            }}
          >
            {busy === c.origin ? "…" : "Disconnect"}
          </button>
        </li>
      ))}
    </ul>
  );
}

function SitesDialog({ connections, close }: { connections: DappConnection[]; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="cnSheet"
      aria-label="Connected sites"
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <article>
        <div className="dialogTitle">
          <h2>Connected sites</h2>
          <button className="round" aria-label="Close" onClick={close}>
            <X />
          </button>
        </div>
        <ConnectedSites connections={connections} />
        <p className="cnNote">
          Each site sees only the account it is connected to. Disconnecting hides it from the site; the account and its money stay
          in your wallet.
        </p>
      </article>
    </dialog>
  );
}

/** Profile's "Connected websites" card, in the extension only (websites connect through the extension). */
export function ConnectedSitesCard() {
  const { connections } = useBridge();
  const [extension, setExtension] = useState(false);
  useEffect(() => setExtension(inExtension()), []);
  if (!extension) return null;
  return (
    <section className="dkCard dkSettings">
      <span className="dkLabel">Connected websites</span>
      <p className="cnNote">Each website sees only the account you connected it to, never your main account.</p>
      <ConnectedSites connections={connections} />
    </section>
  );
}

export default function ConnectRequests() {
  const { asks, connections } = useBridge();
  const [sites, setSites] = useState(false);
  const [extension, setExtension] = useState(false);
  useEffect(() => {
    if (!inExtension()) return;
    setExtension(true);
    return startBridge();
  }, []);
  if (!extension) return null;
  const ask = asks[0];
  return (
    <>
      {connections.length > 0 && !ask && (
        <button className="key sm cnChip" onClick={() => setSites(true)} aria-label={`Connected sites: ${connections.length}`} title="Connected sites">
          <Link2 size={16} aria-hidden />
          {connections.length}
        </button>
      )}
      {sites && !ask && <SitesDialog connections={connections} close={() => setSites(false)} />}
      {ask && <Sheet key={ask.id} ask={ask} position={1} total={asks.length} />}
    </>
  );
}
