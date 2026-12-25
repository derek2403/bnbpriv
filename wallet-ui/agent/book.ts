import type { Price } from "./market";
// The simulation only accepts a closing value from a new public reverse quote.
// Integer amounts in USDC base units. No signer or funding API here.
export type Book = {
  cycle: number;
  spent: number;
  pnl: number;
  position?: { cost: number; bnb: string };
  last?: string;
};
export const emptyBook: Book = { cycle: 1, spent: 0, pnl: 0 };
export function stopReason(book: Book, cost: number) {
  if (book.position) return "Close the open position first.";
  if (!Number.isSafeInteger(cost) || cost <= 0 || cost > 20000000) return "Maximum 20 USDC per trade.";
  if (book.pnl <= -10000000) return "10 USDC loss threshold reached.";
  if (book.spent + cost > 60000000) return "60 USDC session budget reached.";
  return "";
}
export function enter(book: Book, q: Price): Book {
  const cost = Math.round(Number(q.amount) * 1e6);
  const reason = stopReason(book, cost);
  if (reason) throw Error(reason);
  if (Date.now() - q.at > 30000 || !Number.isFinite(q.impact) || q.impact >= 3)
    throw Error("Refresh the quote or reduce price impact.");
  return { ...book, spent: book.spent + cost, position: { cost, bnb: q.output } };
}
export function settle(book: Book, proceeds: number): Book {
  if (!book.position || !Number.isSafeInteger(proceeds) || proceeds < 0) throw Error("Cannot settle this cycle.");
  const delta = proceeds - book.position.cost;
  return {
    cycle: book.cycle + 1,
    spent: book.spent,
    pnl: book.pnl + delta,
    last: `Wallet #${book.cycle} retired · ${delta > 0 ? "+" : ""}${delta / 1e6} USDC`,
  };
}
