"use client";
// Payment requests, the Request tab of Receive: ask for an amount of a token, share the link or its QR code, and
// later check whether it was paid. A normal request is an on-chain transaction with the amount hidden; a private
// one pays a one-time address (any token with a relay) and nothing goes on-chain until someone pays it.
import { useEffect, useState } from "react";
import { Check, Copy, EyeOff, QrCode, RefreshCw } from "lucide-react";
import { formatAmount, parseAmount, relayOf, type AssetSymbol, type PaymentRequest, type RequestStatus, type SignIntent } from "@snap/utils/mock";

import { tokens } from "./data";
import Dropdown from "./Dropdown";
import { TokenIcon } from "./Icons";
import { payUrl } from "./payLinks";
import { mask, useHideBalances } from "./privacy";
import Qr from "./Qr";
import { ShareButton, useCopy } from "./ReceivePage";
import { coreMode, getSnap } from "./snap";
import { Chip, Well } from "./Surfaces";
import TxLink from "./TxLink";
import { isCancel } from "./ConfirmSheet";
import { ASSET_SYMBOLS, displayName } from "./stocks";
import { errorText } from "./errors";
import { mainFeePayer } from "./gas";
import { MainGasActions, mainGasHelp } from "./GasActions";

/** A normal request is a transaction from the main account (PaymentRequests.create): what it does, for the confirmation sheet. */
function requestIntent(asset: AssetSymbol, amount: bigint, memo: string): SignIntent {
  const what = `${formatAmount(amount)} ${asset}`;
  return {
    title: `Request ${what}`,
    rows: [{ label: "Amount", value: what }, ...(memo ? [{ label: "Note", value: memo }] : []), { label: "Paid to", value: "Your main account" }],
    public: [
      "That your main address made a payment request, and when",
      "Your main address, to whoever opens the link",
      `The amount${memo ? " and the note" : ""}, to anyone with the link (they travel in it, not on-chain)`,
    ],
    private: ["The amount, on-chain", "Whether it was paid in full: only you can check"],
    feePayer: mainFeePayer(),
    steps: [{ label: "Create request", functionName: "create" }],
  };
}

/** Every asset the core knows (stocks included), from its asset list. */
const ASSETS: AssetSymbol[] = ASSET_SYMBOLS;
/** Private receive moves money through the token's relay: only a token with one can be asked for privately. */
const canReceivePrivately = (asset: AssetSymbol) => relayOf(asset) !== undefined;
const MEMO_MAX = 60;

const colorOf = (symbol: string) => tokens.find((t) => t.symbol === symbol)?.color;
const plain = (e: unknown) => errorText(e);
const stepText = (p: { step: string; detail?: string }) => p.detail ?? `${p.step[0]!.toUpperCase()}${p.step.slice(1)}…`;
const when = (ms: number) =>
  new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** "Not paid yet", "Paid 5 of 20 USDC" or "Paid in full". */
function statusText(s: RequestStatus, r: PaymentRequest, hidden: boolean) {
  if (s.paidInFull) return "Paid in full";
  if (s.paid === 0n) return "Not paid yet";
  return `Paid ${mask(hidden, formatAmount(s.paid))} of ${mask(hidden, formatAmount(r.amount))} ${r.asset}`;
}

/** The QR code and the link of a request, with Copy and Share. The QR and the copied text are the web address. */
function LinkCard({ request, hidden }: { request: PaymentRequest; hidden: boolean }) {
  const url = payUrl(request.link);
  const { copied, copy } = useCopy();
  return (
    <div className="reqLink">
      <div className="rcvQr">
        <Qr text={url} label="QR code of the payment link" />
      </div>
      <p className="reqLinkText">{url}</p>
      <div className="rcvButtons">
        <button type="button" className="key rcvButton" onClick={() => void copy(url)}>
          {copied ? <Check size={17} /> : <Copy size={17} />}
          {copied ? "Copied" : "Copy link"}
        </button>
        <ShareButton
          text={url}
          title={`Payment request: ${mask(hidden, formatAmount(request.amount))} ${request.asset}`}
        />
      </div>
    </div>
  );
}

function RequestRow({
  request,
  status,
  checking,
  busy,
  check,
  error,
  hidden,
}: {
  request: PaymentRequest;
  status?: RequestStatus;
  /** Why the last check failed. */
  error?: string;
  checking: boolean;
  /** Another row is being checked: one at a time. */
  busy: boolean;
  check: () => void;
  hidden: boolean;
}) {
  const [showLink, setShowLink] = useState(false);
  return (
    <li className="reqRow">
      <div className="reqRowTop">
        <TokenIcon symbol={request.asset} size={36} color={colorOf(request.asset)} />
        <span className="reqRowMain">
          <strong>
            {mask(hidden, formatAmount(request.amount))} {request.asset}
          </strong>
          {request.memo && <small className="reqRowMemo">{request.memo}</small>}
          <small>
            {request.privateReceive ? "Private" : "Normal"} · {when(request.createdAt)}
            <TxLink hash={request.hash} before=" · " />
          </small>
        </span>
        {request.privateReceive && (
          <span title="Pays a one-time address">
            <Chip kind="private" icon={false} className="reqChip">
              <EyeOff aria-hidden />
              Private
            </Chip>
          </span>
        )}
      </div>
      {(status || checking) && (
        <p className={`reqStatus ${status?.paidInFull ? "full" : status && status.paid > 0n ? "part" : ""}`} aria-live="polite">
          {checking ? "Checking… this can take a minute or more" : statusText(status!, request, hidden)}
        </p>
      )}
      {error && !checking && (
        <p className="sndError" role="alert">
          Couldn't check it: {error}
        </p>
      )}
      {request.privateReceive && (
        <p className="reqHint">
          Payments wait at its one-time address until you move them into your private balance from the Private tab.
        </p>
      )}
      <div className="reqRowButtons">
        <button type="button" className="key sm reqSmall" onClick={check} disabled={checking || busy}>
          <RefreshCw size={15} className={checking ? "reqSpin" : undefined} />
          {checking ? "Checking…" : status ? "Check again" : "Check payment"}
        </button>
        <button type="button" className="key sm reqSmall" aria-expanded={showLink} onClick={() => setShowLink(!showLink)}>
          <QrCode size={15} />
          {showLink ? "Hide link" : "Show link"}
        </button>
      </div>
      {showLink && <LinkCard request={request} hidden={hidden} />}
    </li>
  );
}

export default function RequestPanel() {
  const { hidden } = useHideBalances();
  const demo = coreMode() === "demo";
  const [asset, setAsset] = useState<AssetSymbol>("USDC");
  const [text, setText] = useState("");
  const [memo, setMemo] = useState("");
  const [priv, setPriv] = useState(true);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  /** The error was that nothing can pay the network fee: the ways out, as buttons. */
  const [gasHelp, setGasHelp] = useState(false);
  /** A calm note, e.g. after the confirmation sheet was cancelled. */
  const [notice, setNotice] = useState("");
  const [created, setCreated] = useState<PaymentRequest | null>(null);

  const [list, setList] = useState<PaymentRequest[] | null>(null);
  const [listError, setListError] = useState("");
  const [statuses, setStatuses] = useState<Record<string, RequestStatus>>({});
  const [checking, setChecking] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<{ id: string; message: string } | null>(null);

  async function loadList() {
    try {
      const requests = await (await getSnap()).payments.requests();
      setList([...requests].sort((a, b) => b.createdAt - a.createdAt));
      setListError("");
    } catch (e) {
      setList((l) => l ?? []);
      setListError(plain(e));
    }
  }
  useEffect(() => {
    let live = true;
    void getSnap()
      .then((s) => s.payments.requests())
      .then(
        (requests) => live && setList([...requests].sort((a, b) => b.createdAt - a.createdAt)),
        (e) => {
          if (!live) return;
          setList([]);
          setListError(plain(e));
        },
      );
    return () => {
      live = false;
    };
  }, []);

  const canPrivate = canReceivePrivately(asset);
  const isPrivate = canPrivate && priv;
  const typed = Number(text) || 0;
  const amount = typed > 0 ? parseAmount(text) : 0n;
  const ready = amount > 0n && !progress;

  function chooseAsset(next: AssetSymbol) {
    // The dropdown can't be disabled: ignore changes while a request is being made.
    if (progress) return;
    setAsset(next);
    // Private receive is on by default for every token with a relay, and off for the rest.
    setPriv(canReceivePrivately(next));
    setError("");
  }

  async function create() {
    if (!ready) return;
    setError("");
    setGasHelp(false);
    setNotice("");
    setProgress(isPrivate ? "Making a one-time address…" : "Waiting for you to confirm…");
    try {
      const snap = await getSnap();
      // A private request is off-chain (nothing to sign); a normal one is a transaction the sheet describes.
      const request = await snap.payments.createRequest(
        { asset, amount, memo: memo.trim() || undefined, privateReceive: isPrivate },
        { onProgress: (p) => setProgress(stepText(p)), intent: isPrivate ? undefined : requestIntent(asset, amount, memo.trim()) },
      );
      setCreated(request);
      setList((l) => [request, ...(l ?? []).filter((r) => r.id !== request.id)]);
      void loadList();
    } catch (e) {
      // Cancelled in the confirmation sheet: nothing went out, and the form is ready to try again.
      if (isCancel(e)) setNotice("Cancelled. Nothing was sent.");
      else {
        setError(plain(e));
        setGasHelp(mainGasHelp(e));
      }
    }
    setProgress("");
  }

  async function check(r: PaymentRequest) {
    if (checking) return;
    setChecking(r.id);
    setCheckError(null);
    try {
      const status = await (await getSnap()).payments.requestStatus(r.id);
      setStatuses((s) => ({ ...s, [r.id]: status }));
    } catch (e) {
      setCheckError({ id: r.id, message: plain(e) });
    }
    setChecking(null);
  }

  function startOver() {
    setCreated(null);
    setText("");
    setMemo("");
    setError("");
    setPriv(canReceivePrivately(asset));
  }

  return (
    <div className="rcvPanel req">
      {created ? (
        <div className="reqResult" role="status">
          <span className="reqResultTick" aria-hidden>
            <Check size={24} />
          </span>
          <h2 className="reqResultAmount">
            {mask(hidden, formatAmount(created.amount))} {created.asset}
          </h2>
          {created.memo && <p className="reqResultMemo">“{created.memo}”</p>}
          <LinkCard request={created} hidden={hidden} />
          <p className="sndNote">
            {created.privateReceive
              ? "Pays a one-time address, so the payer never learns your main address."
              : "The payer sees your address. The amount stays hidden on-chain, and only you can see whether it was paid in full."}{" "}
            Anyone with the link can see the amount{created.memo ? " and the note" : ""}.
          </p>
          {demo && (
            <p className="sndNote">Demo wallet: this link only opens in this browser until you reload, and no real funds move.</p>
          )}
          <TxLink hash={created.hash} label="Request on BscScan" className="txBlock" />
          <button type="button" className="key ghost rcvLink" onClick={startOver}>
            New request
          </button>
        </div>
      ) : (
        <form
          className="reqForm"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <h2 className="fieldLabel" id="req-amount">
            Amount
          </h2>
          <div className="amountWell sndBox">
            <div className="amountTop">
              <input
                inputMode="decimal"
                aria-labelledby="req-amount"
                placeholder="0"
                autoComplete="off"
                value={text}
                disabled={!!progress}
                onChange={(e) => {
                  const next = e.target.value.replace(/,/g, "");
                  if (/^\d{0,12}(\.\d{0,6})?$/.test(next)) setText(next);
                  setError("");
                }}
              />
              <Dropdown
                className="reqToken"
                ariaLabel={`Token: ${asset}. Change`}
                align="right"
                value={asset}
                onChange={(v) => chooseAsset(v as AssetSymbol)}
                options={ASSETS.map((s) => ({ value: s, label: s, hint: displayName(s) }))}
              >
                <TokenIcon symbol={asset} size={28} color={colorOf(asset)} />
                <span>{asset}</span>
              </Dropdown>
            </div>
          </div>

          <h2 className="fieldLabel">
            <label htmlFor="req-memo">Note (optional)</label>
          </h2>
          <Well className="reqMemo">
            <input
              id="req-memo"
              placeholder="What it's for, e.g. Dinner on Friday"
              maxLength={MEMO_MAX}
              autoComplete="off"
              value={memo}
              disabled={!!progress}
              onChange={(e) => setMemo(e.target.value.slice(0, MEMO_MAX))}
            />
          </Well>
          <p className="reqHint">
            The note and the amount travel in the link: anyone with the link can read them.
            <span className="reqCount">
              {memo.length}/{MEMO_MAX}
            </span>
          </p>

          <button
            type="button"
            className="reqSwitchRow"
            role="switch"
            aria-checked={isPrivate}
            disabled={!canPrivate || !!progress}
            onClick={() => setPriv(!priv)}
          >
            <span>
              <strong>Private receive</strong>
              <small>
                {!canPrivate
                  ? `${asset} can't be received privately yet.`
                  : isPrivate
                    ? asset === "BNB"
                      ? "Pays a one-time address, so the payer never learns your main address. The payer must pay this link with SNAP!: BNB sent straight to the address can't be moved."
                      : "Pays a one-time address, so the payer never learns your main address."
                    : "The payer sees your address. The amount stays hidden on-chain, and only you can see whether it was paid in full."}
              </small>
            </span>
            <span className={`reqSwitch ${isPrivate ? "on" : ""}`} aria-hidden />
          </button>
          {!isPrivate && !demo && (
            <p className="reqHint">Creating it is a public transaction from your main address; the amount stays hidden.</p>
          )}

          {error && (
            <div className="sndError" role="alert">
              {error}
              {gasHelp && <MainGasActions />}
            </div>
          )}
          {notice && (
            <p className="sndNote" role="status">
              {notice}
            </p>
          )}
          <footer className="sndFoot">
            <button className="key primary lg wide" disabled={!ready} aria-live="polite">
              {progress || "Create request"}
            </button>
          </footer>
        </form>
      )}

      <section className="reqList" aria-label="Your requests">
        <h2>Your requests</h2>
        {listError && !!list?.length && (
          <p className="sndError" role="alert">
            Couldn't refresh the list: {listError}
          </p>
        )}
        {list === null ? (
          <p className="sndNote">Loading…</p>
        ) : list.length === 0 ? (
          <p className="sndNote">{listError || "No requests yet."}</p>
        ) : (
          <ul>
            {list.map((r) => (
              <RequestRow
                key={r.id}
                request={r}
                status={statuses[r.id]}
                checking={checking === r.id}
                busy={!!checking && checking !== r.id}
                check={() => void check(r)}
                error={checkError?.id === r.id ? checkError.message : undefined}
                hidden={hidden}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
