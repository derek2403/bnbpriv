"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AlertTriangle, Link2, ShieldCheck, X } from "lucide-react";
import { formatEther } from "viem";
import { useAccountList } from "../accountStore";
import { readableMessage } from "../connect/ConnectRequests";
import { subscribeNetworkMode } from "../nym/mode";
import { coreMode } from "../snap";
import TxLink from "../TxLink";
import { projectId } from "./config";
import * as wc from "./controller";
import type { Pending } from "./types";
import "./walletconnect.css";

const useWalletConnect = () => useSyncExternalStore(wc.subscribe, wc.getState, wc.getState);
/** Whether the relay may be used in the current network mode (follows a switch in Profile). */
const useRelayAllowed = () => useSyncExternalStore(subscribeNetworkMode, wc.relayAllowed, () => false);
const network = "BNB Smart Chain testnet · 97";
const describe = (method: string) => ({
  personal_sign: "Sign messages",
  eth_signTypedData_v4: "Sign typed data",
  eth_sendTransaction: "Send transactions",
}[method] ?? method);

function Peer({ origin, verified }: { origin: string; verified: boolean }) {
  return (
    <div className="wcPeer">
      <strong><bdi>{origin}</bdi></strong>
      {verified ? <span className="wcVerified"><ShieldCheck size={16} /> Domain matches</span> :
        <span className="cnWarn"><AlertTriangle size={16} /> Cannot verify this app. Continue only if you trust it.</span>}
    </div>
  );
}

function Address({ value }: { value: string }) {
  return <code className="wcAddress">{value.slice(0, 22)}<wbr />{value.slice(22)}</code>;
}

export function WalletConnectCard() {
  const { status, sessions, pending, busy, error, notice, noticeHash } = useWalletConnect();
  const [id, setId] = useState(projectId);
  const input = useRef<HTMLInputElement>(null);
  const demo = coreMode() === "demo";
  const blocked = !useRelayAllowed();
  return (
    <section className="dkCard wcCard" aria-label="WalletConnect">
      <div className="dkCardTop">
        <span className="dkLabel"><Link2 size={18} aria-hidden />WalletConnect</span>
        {status !== "off" && <button className="key sm cnSmall" onClick={() => void wc.stop()} disabled={busy}>Stop</button>}
      </div>
      <p className="cnNote">{network}{demo && " · Offline demo"}</p>
      {status === "off" ? (
        demo ? <>
          <p>Connect a sample app and sign a fixed demo message locally. The signature stays on your device.</p>
          <button className="key primary cnPrimary" disabled={busy} onClick={() => void wc.startDemo()}>Try demo</button>
        </> : blocked ? (
          <p className="cnNote">{wc.RELAY_BLOCKED}</p>
        ) : <>
          <p>WalletConnect contacts its relay and verification services directly. They may see your IP address and connection timing.</p>
          {!projectId && <label>WalletConnect project ID
            <input value={id} onChange={e => setId(e.target.value.trim())} autoComplete="off" spellCheck={false} placeholder="32 hexadecimal characters" />
          </label>}
          <button className="key primary cnPrimary" disabled={busy || !/^[a-f0-9]{32}$/i.test(id)} onClick={() => void wc.start(id)}>Allow direct connection</button>
        </>
      ) : <>
        {status === "starting" && <p role="status">Starting WalletConnect…</p>}
        {status === "pairing" && <p role="status">Waiting for the app…</p>}
        {!demo && status === "ready" && <form onSubmit={e => {
          e.preventDefault();
          if (!input.current || busy || pending) return;
          const uri = input.current.value.trim();
          input.current.value = "";
          void wc.pair(uri);
        }}>
          <label>Pairing link
            <input ref={input} type="password" autoComplete="off" spellCheck={false} placeholder="Paste the wc: link from your app" required />
          </label>
          <button className="key primary cnPrimary" disabled={busy || !!pending}>Pair</button>
        </form>}
        {sessions.map(session => (
          <div className="wcSession" key={session.topic}>
            <Peer {...session} />
            <span className="cnNote">Account · Expires {new Date(session.expiry * 1000).toLocaleString()}</span>
            <Address value={session.address} />
            <span>{session.methods.map(describe).join(" · ")}</span>
            <button className="key sm cnSmall" disabled={busy} onClick={() => void wc.disconnect(session.topic)}>Disconnect</button>
          </div>
        ))}
        <p className="cnNote">Keep SNAP! open and unlocked. Stopping ends all sessions. Your accounts and funds stay on the Accounts page.</p>
      </>}
      {notice && !error && !pending && <div className="wcVerified" role="status"><ShieldCheck size={18} aria-hidden />{notice}<TxLink hash={noticeHash} before=" " /></div>}
      {error && !pending && <div role="alert" className="cnError">{error} <button className="key sm cnSmall" onClick={wc.clearError}>Dismiss</button></div>}
    </section>
  );
}

function Payload({ item }: { item: Extract<Pending, { kind: "request" }> }) {
  const { action } = item;
  return <>
    <span className="cnLabel">Account</span>
    <Address value={item.address} />
    {action.kind === "message" ? <>
      <span className="cnLabel">Message</span>
      <pre className="cnText">{readableMessage(action.message).text}</pre>
      <details><summary>Original message</summary><pre className="cnText">{JSON.stringify(action.message)}</pre></details>
    </> : action.kind === "typed" ? <>
      <span className="cnLabel">Typed data</span><pre className="cnText">{action.json}</pre>
    </> : <>
      <span className="cnLabel">Recipient</span><code>{action.tx.to ?? "Contract creation"}</code>
      <strong>{formatEther(BigInt(action.tx.value ?? "0x0"))} BNB</strong>
      <pre className="cnText">{JSON.stringify(action.tx, null, 2)}</pre>
    </>}
  </>;
}

/**
 * Which account the app sees: a new one made for it (the default), or one of the user's own accounts (other sites' and
 * apps' accounts stay with them), as on the extension's connect sheet.
 */
function AccountPick({ value, choose }: { value: string; choose: (v: string) => void }) {
  const { accounts } = useAccountList();
  const own = (accounts ?? []).filter((a) => a.protocol !== "other");
  return <>
    <label className="wcPick">Account
      <select className="cnSelect" value={value} onChange={(e) => choose(e.target.value)}>
        <option value="new">A new account for this app</option>
        {own.map((a) => <option key={a.index} value={`${a.index}:${a.address}`}>{a.label} · {a.address.slice(0, 6)}…{a.address.slice(-4)}</option>)}
      </select>
    </label>
    <p className="cnNote">
      {value === "new" ? "The app sees only this new account's address, never your main account or your private balance."
        : "Using the same account here and in other apps links that activity together."}
    </p>
    <p className="cnNote">To send from it, add BNB or USDC to it on the Accounts page: SNAP!&apos;s relay funds it from your private balance, so the chain shows no direct transfer from your main account.</p>
  </>;
}

const toChoice = (v: string): wc.AccountChoice => {
  if (v === "new") return "new";
  const [index, address] = v.split(":");
  return { index: Number(index), address: address! };
};

function Review({ item }: { item: Pending }) {
  const { busy, error } = useWalletConnect();
  const [armed, setArmed] = useState<Pending>();
  const [account, setAccount] = useState("new");
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
    if (ref.current) ref.current.scrollTop = 0;
    const timer = setTimeout(() => setArmed(item), 800);
    return () => clearTimeout(timer);
  }, [item]);
  const connect = item.kind === "proposal";
  const title = connect ? "Connect to this app?" : item.action.kind === "send" ? "Review transaction" : item.action.kind === "typed" ? "Review typed data" : "Review message";
  return (
    <dialog ref={ref} className="cnSheet wcReview" aria-label={title} onCancel={e => { e.preventDefault(); if (!busy) void wc.reject(); }}>
      <span className="sheetGrab" aria-hidden />
      <article>
        <div className="dialogTitle">
          <h2>{title}</h2>
          <button className="key icon sm round" aria-label="Close" disabled={busy} onClick={() => void wc.reject()}><X size={18} /></button>
        </div>
        <span className="cnNote">WalletConnect{coreMode() === "demo" && " · Offline demo"}</span>
        <Peer {...item} />
        <div className="cnBody">
          <span>{network}</span>
          {connect ? <>
            <AccountPick value={account} choose={setAccount} />
            <span className="cnLabel">You approve each request separately</span>
            <ul className="cnPoints">{item.methods.map(method => <li key={method}>{describe(method)}</li>)}</ul>
          </> : <Payload item={item} />}
        </div>
        {error && <p className="cnError" role="alert">{error}</p>}
        <div className="cnButtons">
          <button className="key cnSecondary" disabled={busy} onClick={() => void wc.reject()}>Reject</button>
          <button className="key primary cnPrimary armKey" disabled={busy || armed !== item} data-arming={!busy && armed !== item ? "" : undefined} onClick={() => void wc.approve(connect ? toChoice(account) : undefined)}>
            {busy ? "Working…" : connect ? "Connect" : "Continue"}
          </button>
        </div>
      </article>
    </dialog>
  );
}

export function WalletConnectRequests({ changed }: { changed: () => void }) {
  const { pending, sessions } = useWalletConnect();
  const previous = useRef(sessions.length);
  useEffect(() => wc.mount(), []);
  useEffect(() => {
    if (previous.current < sessions.length) changed();
    previous.current = sessions.length;
  }, [sessions.length, changed]);
  return pending ? <Review item={pending} /> : null;
}
