import { http } from "viem";
import { createConfig, injected, mock } from "wagmi";
import { bscTestnet, hardhat } from "wagmi/chains";

import { chainId, isLocal } from "./deployment";

// Accounts 2 and 3 of Hardhat's public test mnemonic. The local node signs for them, so the app can
// be tried without a wallet. They are never offered on a public network.
const LOCAL_TRADERS = [
  "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
] as const;

const rpcUrl = process.env.NEXT_PUBLIC_RPC_URL || undefined;

export const config = createConfig({
  chains: [isLocal ? hardhat : bscTestnet],
  connectors: isLocal
    ? [injected(), ...LOCAL_TRADERS.map((account) => mock({ accounts: [account], features: { reconnect: true } }))]
    : [injected()],
  transports: {
    [hardhat.id]: http(chainId === hardhat.id ? rpcUrl : undefined),
    [bscTestnet.id]: http(chainId === bscTestnet.id ? (rpcUrl ?? "https://bsc-testnet-rpc.publicnode.com") : undefined),
  },
  pollingInterval: 1_500,
});

declare module "wagmi" {
  interface Register {
    config: typeof config;
  }
}
