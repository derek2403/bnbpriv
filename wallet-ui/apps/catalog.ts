// Every app the wallet can launch. Native apps run inside SNAP! with encrypted positions; shielded apps are
// public protocols reached through a sub-wallet funded by the relay, so they can't link back to you.
import { categories } from "../data";

export type AppKind = "native" | "shielded";
export type AppView = "swap" | "perps" | "markets" | "stocks" | "protocol";

export interface AppEntry {
  id: string;
  name: string;
  /** The category it belongs to in data.ts (its colours and mark come from there). */
  category: string;
  kind: AppKind;
  view: AppView;
  description: string;
  /** Where the protocol lives, for shielded apps (opened in a new tab, connected through the sub-wallet). */
  url?: string;
  /** Where it runs today. */
  network: "BNB testnet" | "BNB Chain";
  /** A shielded app wrapped inside SNAP! (snap.protocols): used from its sub-wallet in the app, not by opening the site. */
  integrated?: boolean;
  /**
   * Testnet: where the app's own test funds come from, when it hands them out itself (Aster's faucet). Funding its
   * sub-wallet through the relay is then optional, so the app leads with this instead of "Fund X to start".
   */
  ownTestFunds?: string;
}

export const apps: AppEntry[] = [
  { id: "snap-swap", name: "Private swap", category: "Swaps", kind: "native", view: "swap", network: "BNB testnet", description: "Swap in private batches traded on PancakeSwap. Only the batch total, with noise, is public." },
  { id: "snap-perps", name: "SNAP! perps", category: "Perpetuals", kind: "native", view: "perps", network: "BNB testnet", description: "Long or short with hidden size, side, stop-loss and liquidation price." },
  { id: "snap-markets", name: "SNAP! markets", category: "Prediction markets", kind: "native", view: "markets", network: "BNB testnet", description: "Stake on outcomes with your side and size hidden until the market settles." },
  { id: "snap-stocks", name: "SNAP! stocks", category: "Tokenized stocks", kind: "native", view: "stocks", network: "BNB testnet", description: "Buy and sell tokenized stocks like Apple, NVIDIA and Tesla through private swaps. Test tokens on testnet." },
  { id: "pancakeswap", name: "PancakeSwap", category: "Swaps", kind: "shielded", view: "protocol", network: "BNB testnet", integrated: true, url: "https://pancakeswap.finance", description: "The largest DEX on BNB Chain, used right here from a sub-wallet that isn't linked to you." },
  { id: "aster", name: "Aster", category: "Perpetuals", kind: "shielded", view: "protocol", network: "BNB testnet", integrated: true, ownTestFunds: "Aster's faucet gives each sub-wallet free test margin, so you don't need to fund it first.", url: "https://www.asterdex.com", description: "Perpetuals on BNB Chain, traded right here. Your positions sit in a fresh sub-wallet." },
  { id: "predictfun", name: "Predict Fun", category: "Prediction markets", kind: "shielded", view: "protocol", network: "BNB testnet", integrated: true, url: "https://predict.fun", description: "Prediction markets on BNB Chain, bet right here through a shielded sub-wallet." },
  { id: "sofa", name: "SOFA", category: "Options", kind: "shielded", view: "protocol", network: "BNB Chain", url: "https://www.sofa.org", description: "Buy and sell options without showing your strategy." },
  { id: "bstocks", name: "bStocks", category: "Tokenized stocks", kind: "shielded", view: "protocol", network: "BNB Chain", url: "https://www.bstocks.com", description: "Tokenized shares, held in a sub-wallet." },
  { id: "ondo", name: "Ondo", category: "Tokenized stocks", kind: "shielded", view: "protocol", network: "BNB Chain", url: "https://ondo.finance", description: "Tokenized stocks and treasuries." },
  { id: "venus", name: "Venus", category: "Treasuries and yield", kind: "shielded", view: "protocol", network: "BNB testnet", integrated: true, url: "https://venus.io", description: "Lend and borrow right here, without showing your cash position." },
  { id: "lista", name: "Lista DAO", category: "Treasuries and yield", kind: "shielded", view: "protocol", network: "BNB Chain", url: "https://lista.org", description: "Liquid staking and lending on BNB Chain." },
  { id: "flap", name: "Flap", category: "Meme coins", kind: "shielded", view: "protocol", network: "BNB testnet", integrated: true, url: "https://flap.sh", description: "Buy and sell launchpad tokens right here, from a sub-wallet nobody can tie to you." },
  { id: "fourmeme", name: "Four.meme", category: "Meme coins", kind: "shielded", view: "protocol", network: "BNB Chain", url: "https://four.meme", description: "Join launches without broadcasting your entries." },
];

/**
 * An app that only works on BNB Chain mainnet. SNAP! runs on BNB testnet, so the gallery lists these apart and
 * their page explains instead of offering a testnet sub-wallet.
 */
export const mainnetOnly = (app: AppEntry) => app.network === "BNB Chain";

/** The category entry (colours, mark, section) an app belongs to. */
export const categoryOf = (app: AppEntry) => categories.find((c) => c.name === app.category)!;

/** What every app screen receives. */
export interface AppViewProps {
  app: AppEntry;
  /** Call after anything that changes balances, so the wallet on the left refreshes. */
  changed: () => void;
}
