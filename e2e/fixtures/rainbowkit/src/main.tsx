// A website as a RainbowKit developer would write it: ordinary EIP-6963 discovery and nothing about SNAP!, so a
// discovery problem in the extension shows here. It has no WalletConnect, so it needs no project ID.
import "@rainbow-me/rainbowkit/styles.css";

import { ConnectButton, RainbowKitProvider } from "@rainbow-me/rainbowkit";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { custom, http, verifyMessage, type EIP1193Provider } from "viem";
import { createConfig, useAccount, useSignMessage, useSwitchChain, WagmiProvider } from "wagmi";
import { bsc, bscTestnet } from "wagmi/chains";

/** The site's own reads (the balance on the button). Offline unless VITE_RPC_URL names a BNB testnet node. */
const rpcUrl = import.meta.env.VITE_RPC_URL as string | undefined;
const offline = (chainId: number) =>
  custom({
    async request({ method }: { method: string }) {
      if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
      if (method === "eth_getBalance" || method === "eth_blockNumber") return "0x0";
      throw new Error(`The test site is offline: no ${method}`);
    },
  });

const config = createConfig({
  // Mainnet is here only to ask the wallet for a network it doesn't support.
  chains: [bscTestnet, bsc],
  transports: { [bscTestnet.id]: rpcUrl ? http(rpcUrl) : offline(bscTestnet.id), [bsc.id]: offline(bsc.id) },
  multiInjectedProviderDiscovery: true,
});

const describe = (e: unknown) => {
  const err = e as { code?: number; shortMessage?: string; message?: string };
  return `${err.code ?? "no code"}: ${err.shortMessage ?? err.message ?? String(e)}`;
};

function Site() {
  const { address, chainId, status, connector } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const { switchChainAsync } = useSwitchChain();
  const [signature, setSignature] = useState("none");
  const [network, setNetwork] = useState("not asked");
  const [permission, setPermission] = useState("not asked");

  // A signature belongs to the account that made it.
  useEffect(() => setSignature("none"), [address]);

  async function sign() {
    if (!address) return;
    setSignature("waiting for the wallet");
    // A new challenge each time: an old signature can't pass for this one.
    const message = `Sign in to the SNAP! RainbowKit test site\nSite: ${location.origin}\nNonce: ${crypto.randomUUID()}`;
    try {
      const signed = await signMessageAsync({ message });
      setSignature((await verifyMessage({ address, message, signature: signed })) ? "verified" : "DOES NOT MATCH the address");
    } catch (e) {
      setSignature(`failed ${describe(e)}`);
    }
  }

  async function mainnet() {
    setNetwork("waiting for the wallet");
    try {
      await switchChainAsync({ chainId: bsc.id });
      setNetwork("switched");
    } catch (e) {
      setNetwork(`refused ${describe(e)}`);
    }
  }

  /** What the wallet itself lets this site see, whatever wagmi remembers. */
  async function check() {
    if (!connector) return setPermission("no wallet connected");
    try {
      const provider = (await connector.getProvider()) as EIP1193Provider;
      const accounts = await provider.request({ method: "eth_accounts" });
      setPermission(accounts.length ? `allowed ${accounts.join(", ")}` : "none");
    } catch (e) {
      setPermission(`failed ${describe(e)}`);
    }
  }

  return (
    <main style={{ font: "16px/1.5 system-ui, sans-serif", maxWidth: 720, margin: "32px auto", padding: "0 16px" }}>
      <h1>RainbowKit test site</h1>
      <p>{location.origin}</p>
      <ConnectButton />
      <dl>
        <dt>Status</dt>
        <dd data-testid="status">{status}</dd>
        <dt>Address</dt>
        <dd data-testid="address">{address ?? "none"}</dd>
        <dt>Chain</dt>
        <dd data-testid="chain">{chainId ?? "none"}</dd>
        <dt>Signature</dt>
        <dd data-testid="signature">{signature}</dd>
        <dt>Switch to BNB mainnet</dt>
        <dd data-testid="network">{network}</dd>
        <dt>Permission in the wallet</dt>
        <dd data-testid="permission">{permission}</dd>
      </dl>
      <p style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button onClick={() => void sign()} disabled={!address}>
          Sign a challenge
        </button>
        <button onClick={() => void mainnet()} disabled={!address}>
          Switch to BNB mainnet
        </button>
        <button onClick={() => void check()}>Check permission</button>
      </p>
      <h2>If nothing seems to happen</h2>
      <p>
        The wallet answers in Chrome&apos;s side panel. If it didn&apos;t open, click the SNAP! Wallet icon in the toolbar (a number on it means
        this site is waiting) and unlock it. No icon? Click the puzzle piece and pin SNAP! Wallet. Just installed it? Reload this page.
      </p>
      <h2>Test funds</h2>
      <p>
        This site has its own address on BNB Smart Chain Testnet (97), and it starts empty. To send from it, it needs tBNB for gas: get some
        for the address above from a BNB testnet faucet.
      </p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <WagmiProvider config={config}>
    <QueryClientProvider client={new QueryClient()}>
      <RainbowKitProvider>
        <Site />
      </RainbowKitProvider>
    </QueryClientProvider>
  </WagmiProvider>,
);
