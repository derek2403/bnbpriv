"use client";

import { useState, type ReactNode } from "react";
import { parseEventLogs, type Hex } from "viem";
import { useConnection, useReadContract } from "wagmi";

import { confidentialUSDAbi, testUSDAbi } from "@/generated/abis";
import { chainId, deployment, isLocal } from "@/lib/deployment";
import { decryptPublic, encrypt } from "@/lib/fhevm";
import { formatUsd, parseDecimal } from "@/lib/format";
import { exchange, explain, useSend } from "@/lib/hooks";
import { WalletList } from "./header";
import { Secret, useSecrets } from "./privacy";
import { useToast } from "./toasts";
import { UnlockBar } from "./unlock";

const usd = { address: deployment.testUsd, abi: testUSDAbi, chainId } as const;
const token = { address: deployment.confidentialUsd, abi: confidentialUSDAbi, chainId } as const;
const poll = { refetchInterval: 4_000 };

export function FundsApp() {
  const { address } = useConnection();
  if (!address) {
    return (
      <main className="mx-auto w-full max-w-sm flex-1 p-6">
        <div className="panel p-4">
          <p className="mb-2 px-3 text-sm">Connect a wallet to manage funds.</p>
          <WalletList />
        </div>
      </main>
    );
  }
  return <Funds key={address} address={address} />;
}

function Funds({ address }: { address: Hex }) {
  const send = useSend();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [pending, setPending] = usePendingUnwraps(address);

  const publicBalance = useReadContract({ ...usd, functionName: "balanceOf", args: [address], query: poll }).data;
  const allowance = useReadContract({ ...usd, functionName: "allowance", args: [address, token.address], query: poll }).data;
  const walletHandle = useReadContract({ ...token, functionName: "confidentialBalanceOf", args: [address], query: poll }).data;
  const marginHandle = useReadContract({ ...exchange, functionName: "freeMarginOf", args: [address], query: poll }).data;
  const walletSecrets = useSecrets(token.address, walletHandle ? [walletHandle] : []);
  const marginSecrets = useSecrets(exchange.address, marginHandle ? [marginHandle] : []);
  const wallet = walletSecrets.uint(walletHandle);
  const margin = marginSecrets.uint(marginHandle);

  async function run(label: string, work: () => Promise<string>) {
    setBusy(label);
    try {
      toast(await work());
      return true;
    } catch (error) {
      toast(explain(error), "error");
      return false;
    } finally {
      setBusy(null);
    }
  }

  const faucet = () =>
    run("Getting test USD…", async () => {
      await send({ ...usd, functionName: "faucet" });
      return "10,000 test USD added to your wallet.";
    });

  const wrap = (amount: bigint) =>
    run("Making private…", async () => {
      if ((allowance ?? 0n) < amount) await send({ ...usd, functionName: "approve", args: [token.address, amount] });
      await send({ ...token, functionName: "wrap", args: [address, amount] });
      return "Your dollars are now in encrypted form.";
    });

  const finish = async (request: Hex) => {
    const { clearValues, checkSignaturesArgs } = await decryptPublic(request);
    await send({
      ...token, functionName: "finalizeUnwrap",
      args: [request, clearValues[0].value, checkSignaturesArgs.decryptionProof],
    });
    setPending((all) => all.filter((r) => r !== request));
    return "Back in your wallet as ordinary test USD.";
  };

  const unwrap = (amount: bigint) =>
    run("Making public…", async () => {
      const { handles, inputProof } = await encrypt(token.address, address, [{ type: "euint64", value: amount }]);
      const receipt = await send({ ...token, functionName: "unwrap", args: [address, address, handles[0], inputProof] });
      const [event] = parseEventLogs({ abi: token.abi, eventName: "UnwrapRequested", logs: receipt.logs });
      if (!event) throw new Error("The unwrap request was not found in the transaction.");
      const request = event.args.unwrapRequestId;
      setPending((all) => [...all, request]);
      return finish(request);
    });

  const deposit = (amount: bigint) =>
    run("Depositing…", async () => {
      const { handles, inputProof } = await encrypt(token.address, address, [{ type: "euint64", value: amount }]);
      await send({ ...token, functionName: "confidentialTransferAndCall", args: [exchange.address, handles[0], inputProof, "0x"] });
      return "Margin added. You can trade now.";
    });

  const withdraw = (amount: bigint) =>
    run("Withdrawing…", async () => {
      const { handles, inputProof } = await encrypt(exchange.address, address, [{ type: "euint64", value: amount }]);
      await send({ ...exchange, functionName: "withdraw", args: [handles[0], inputProof] });
      return "Margin returned to your private wallet balance.";
    });

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-6 p-4 sm:p-6">
      <UnlockBar />
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Funds</h1>
        <p className="mt-1 max-w-prose text-sm text-muted">
          Make your dollars private, then move them to the exchange. Wrapping more than you plan to trade hides how much
          is really at stake.
        </p>
      </div>

      {pending.length > 0 && (
        <div className="panel flex flex-wrap items-center justify-between gap-3 border-ink p-4 text-sm">
          <p>An unfinished move back to public dollars is waiting. Its amount is public already.</p>
          <button className="btn h-9" disabled={!!busy} onClick={() => run("Finishing…", () => finish(pending[0]!))}>Finish it</button>
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-3">
        <Balance title="Public wallet" unit="tUSD" note="Anyone can see this balance.">
          {publicBalance === undefined ? "–" : formatUsd(publicBalance)}
        </Balance>
        <Balance title="Private wallet" unit="ctUSD" note="Only you can read this balance.">
          <Secret handle={walletHandle} width="7rem">{wallet === undefined ? undefined : formatUsd(wallet)}</Secret>
        </Balance>
        <Balance title="Free margin" unit="On the exchange" note="Only you can read this balance.">
          <Secret handle={marginHandle} width="7rem">{margin === undefined ? undefined : formatUsd(margin)}</Secret>
        </Balance>
      </div>

      {(walletSecrets.error ?? marginSecrets.error) && (
        <p className="text-sm text-down">Your private balances could not be decrypted. Reload the page to try again.</p>
      )}

      <div className="flex flex-wrap items-center gap-3 text-sm">
        <button className="btn-quiet" disabled={!!busy} onClick={faucet}>Get 10,000 test USD</button>
        <span className="text-muted">Once a day. It has no value.</span>
        {!isLocal && (
          <a className="underline underline-offset-4" href="https://www.bnbchain.org/en/testnet-faucet" target="_blank" rel="noreferrer">
            Get test BNB for fees
          </a>
        )}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Mover
          title="Public ↔ private" note="The amount is public in both directions."
          options={[
            { label: "Make private", max: publicBalance, run: wrap },
            { label: "Make public", max: wallet, run: unwrap },
          ]}
          busy={busy}
        />
        <Mover
          title="Private wallet ↔ margin" note="The amount is encrypted in both directions."
          options={[
            { label: "Deposit", max: wallet, run: deposit },
            { label: "Withdraw", max: margin, run: withdraw },
          ]}
          busy={busy}
        />
      </div>
    </main>
  );
}

function Balance({ title, unit, note, children }: { title: string; unit: string; note: string; children: ReactNode }) {
  return (
    <section className="panel p-4">
      <h2 className="flex justify-between text-sm">
        {title} <span className="text-muted">{unit}</span>
      </h2>
      <p className="mt-3 font-mono text-2xl tabular-nums">{children}</p>
      <p className="mt-2 text-sm text-muted">{note}</p>
    </section>
  );
}

type Option = { label: string; max: bigint | undefined; run: (amount: bigint) => Promise<boolean> };

function Mover({ title, note, options, busy }: { title: string; note: string; options: [Option, Option]; busy: string | null }) {
  const [index, setIndex] = useState<0 | 1>(0);
  const [text, setText] = useState("");
  const [mine, setMine] = useState(false);
  const option = options[index];
  const amount = parseDecimal(text, 6);
  const tooMuch = amount !== null && option.max !== undefined && amount > option.max;

  return (
    <form
      className="panel flex flex-col gap-4 p-4"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!amount) return;
        setMine(true);
        if (await option.run(amount)) setText("");
        setMine(false);
      }}
    >
      <div>
        <h2 className="font-medium">{title}</h2>
        <p className="text-sm text-muted">{note}</p>
      </div>
      <div className="flex gap-5 border-b border-line" role="group" aria-label={title}>
        {options.map((o, i) => (
          <button
            key={o.label} type="button" aria-pressed={i === index} disabled={mine} onClick={() => setIndex(i as 0 | 1)}
            className={`-mb-px border-b-2 pb-2 text-sm ${i === index ? "border-ink font-medium" : "border-transparent text-muted hover:text-ink"}`}
          >
            {o.label}
          </button>
        ))}
      </div>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="flex justify-between">
          Amount
          <button type="button" className="text-muted hover:text-ink disabled:opacity-40" disabled={!option.max} onClick={() => setText((Number(option.max) / 1e6).toString())}>
            Use all
          </button>
        </span>
        <input className="field" inputMode="decimal" placeholder="0.00" value={text} disabled={mine} onChange={(e) => setText(e.target.value)} />
      </label>
      <button className="btn" disabled={!amount || tooMuch || busy !== null}>{mine && busy ? busy : option.label}</button>
      {tooMuch && <p className="text-sm text-down">That is more than you have there.</p>}
    </form>
  );
}

/** Unwrapping takes two transactions. Remembering the first lets it be finished after a reload. */
function usePendingUnwraps(address: Hex) {
  const key = `blindspot.unwraps.${chainId}.${token.address}.${address}`;
  const [list, setList] = useState<Hex[]>(() => JSON.parse(localStorage.getItem(key) ?? "[]") as Hex[]);
  const update = (change: (all: Hex[]) => Hex[]) =>
    setList((all) => {
      const next = change(all);
      localStorage.setItem(key, JSON.stringify(next));
      return next;
    });
  return [list, update] as const;
}
