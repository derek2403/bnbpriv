"use client";
// A slim row in the Home balance card: public tokens sitting at the main address that could be
// shielded. Shown only when there is something worth it (any public USDC, NVDA or TSLA, or BNB beyond what gas
// needs). It never throws: on any error it shows nothing.
import { useEffect, useState } from "react";
import { Eye } from "lucide-react";
import { ASSETS, parseAmount } from "@snap/utils/mock";

import { usd } from "./data";
import { mask, useHideBalances } from "./privacy";
import { getSnap } from "./snap";

/** Public BNB is the native balance, which pays gas: only BNB above this is worth shielding. */
const BNB_KEEP = parseAmount("0.05", ASSETS.BNB.decimals);

export default function PublicBalance({ shield, refresh }: { shield: () => void; refresh: number }) {
  const { hidden } = useHideBalances();
  const [found, setFound] = useState<{ count: number; usd: number } | null>(null);

  useEffect(() => {
    let live = true;
    void getSnap()
      .then((snap) => snap.balances.public())
      .then(
        (balances) => {
          if (!live) return;
          const worth = balances.filter((b) => (b.asset === "BNB" ? b.amount > BNB_KEEP : b.amount > 0n));
          // BNB counts only beyond what gas needs.
          const dollars = (b: (typeof worth)[number]) =>
            b.asset === "BNB" && b.amount > 0n ? ((b.usd ?? 0) * Number(b.amount - BNB_KEEP)) / Number(b.amount) : (b.usd ?? 0);
          setFound(worth.length ? { count: worth.length, usd: worth.reduce((t, b) => t + dollars(b), 0) } : null);
        },
        () => live && setFound(null),
      );
    return () => {
      live = false;
    };
  }, [refresh]);

  if (!found) return null;
  return (
    <div className="shdPublicRow">
      <Eye size={16} aria-hidden />
      <span>
        {found.count} token{found.count === 1 ? "" : "s"} public at your address · {mask(hidden, usd(found.usd))}
      </span>
      <button type="button" onClick={shield}>
        Shield
      </button>
    </div>
  );
}
