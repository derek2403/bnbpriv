// The wallet UI's link to the SNAP! wallet core (@snap/utils). For now the preview runs the core in mock mode:
// a demo wallet with real keys, sample balances and sub-wallets, and a private send that walks through every
// step. Live mode on BNB testnet needs onboarding (create or restore, passcode) and the Nym-routed fetch with the
// cross-origin headers Zama needs; those come with the apps' next step. Until the core answers, the UI shows its
// built-in samples.
import { createMockSnap, parseAmount, type AssetSymbol, type Balance, type Progress, type Snap } from "@snap/utils/mock";

import { tokens, type Account } from "./data";
import { checkOutgoing, recordSpend } from "./limits";

/** The preview's demo wallet lives in memory only; this passcode protects nothing real. */
const DEMO_PASSCODE = "snap-preview-demo";

let ready: Promise<Snap> | undefined;
export function getSnap(): Promise<Snap> {
  ready ??= (async () => {
    const snap = createMockSnap({});
    await snap.keys.create(DEMO_PASSCODE);
    return snap;
  })();
  return ready;
}

/** What the core knows about each account the UI shows, by the account's displayed address. */
export interface AccountSource {
  kind: "main" | "sub-wallet";
  address: `0x${string}`;
  subWallet?: number;
  /** The protocol a sub-wallet was made for, e.g. "aster". */
  protocol?: string;
}
const sources = new Map<string, AccountSource>();
export const sourceOf = (account: Account) => sources.get(account.address);

const short = (address: string) => `${address.slice(0, 7)}…${address.slice(-5)}`;

/** The UI keeps a dollar value per token, in the order of `tokens`. */
function toValues(balances: Balance[]): number[] {
  const values = tokens.map(() => 0);
  for (const b of balances) {
    const i = tokens.findIndex((t) => t.symbol === b.asset);
    if (i >= 0 && b.usd) values[i] = (values[i] ?? 0) + b.usd;
  }
  return values;
}

/** The main account (private balances) followed by each sub-wallet, as the UI's accounts. */
export async function loadAccounts(): Promise<Account[]> {
  const snap = await getSnap();
  const [balances, subWallets] = await Promise.all([snap.balances.private(), snap.subWallets.list()]);
  const main = snap.keys.address();
  const accounts: Account[] = [{ name: "Main account", address: short(main), values: toValues(balances) }];
  sources.set(short(main), { kind: "main", address: main });
  for (const w of subWallets) {
    accounts.push({ name: w.label, address: short(w.address), values: toValues(w.balances) });
    sources.set(short(w.address), { kind: "sub-wallet", address: w.address, subWallet: w.index, protocol: w.protocol });
  }
  return accounts;
}

/** Assets the core can send privately from the main account. */
export const sendable = (symbol: string): symbol is AssetSymbol => ["USDC", "BNB", "NVDA", "TSLA"].includes(symbol);

/** A private send from the main account through the core. Progress: encrypting, signing, sending, confirming. */
export async function sendPrivately(symbol: AssetSymbol, to: string, amount: string, onProgress: (p: Progress) => void) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(to.trim())) throw new Error("Enter a full 0x address");
  const snap = await getSnap();
  const main = snap.keys.address();
  const value = parseAmount(amount);
  const dollars = (Number(value) / 1e6) * ((await snap.balances.prices())[symbol] ?? 0);
  checkOutgoing(main, dollars);
  const result = await snap.payments.send(symbol, to.trim() as `0x${string}`, value, { onProgress });
  recordSpend(main, dollars);
  return result;
}
