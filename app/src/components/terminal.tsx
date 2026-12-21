"use client";

import { useState } from "react";

import { MARKETS } from "@/lib/deployment";
import { Status } from "@/lib/hooks";
import { useAccount } from "./account";
import { AccountPanel } from "./account-panel";
import { Activity } from "./activity";
import { Chart, type PriceMark } from "./chart";
import { EyeIcon } from "./icons";
import { MarketBar } from "./market-bar";
import { OrderPanel } from "./order-panel";
import { usePrivacy } from "./privacy";
import { Tables } from "./tables";
import { TopBar } from "./top-bar";

export function Terminal() {
  const [marketId, setMarketId] = useState(0);
  const { view, setView } = usePrivacy();
  const { rows, prices } = useAccount();
  const market = MARKETS[marketId]!;

  const here = rows.find((r) => r.marketId === marketId && (r.status === Status.Resting || r.status === Status.Open || r.status === Status.Closing));
  const marks: PriceMark[] = [];
  if (here && view === "yours") {
    const add = (label: string, price: bigint | null | undefined, tone: PriceMark["tone"]) => price && marks.push({ label, price: Number(price) / 1e8, tone });
    if (here.status === Status.Resting) add("Limit", here.limit, "text");
    else {
      add("Entry", here.entryPrice, "text");
      add("Liq.", here.liquidation, "accent");
    }
    add("TP", here.target, "long");
    add("SL", here.stop, "short");
  }

  return (
    <div className="flex min-h-dvh flex-col lg:h-dvh">
      <TopBar />
      {view === "public" && (
        <div className="flex shrink-0 items-center justify-center gap-2 bg-accent px-3 py-1.5 text-xs font-medium text-bg">
          <EyeIcon className="size-3.5" />
          Public view: this is all anyone else can see of your account.
          <button className="underline underline-offset-2" onClick={() => setView("yours")}>Back to your view</button>
        </div>
      )}
      <main className="grid flex-1 grid-cols-1 lg:min-h-0 lg:grid-cols-[minmax(0,1fr)_330px] lg:grid-rows-[auto_minmax(0,1fr)_minmax(0,16rem)] xl:grid-cols-[minmax(0,1fr)_19rem_330px]">
        <div className="min-w-0 border-line lg:col-start-1 lg:row-start-1 xl:col-span-2">
          <MarketBar market={market} prices={prices} onSelect={setMarketId} />
        </div>
        <div className="h-[22rem] min-w-0 border-b border-line lg:col-start-1 lg:row-start-2 lg:h-auto lg:border-b-0">
          <Chart market={market} marks={marks} />
        </div>
        <div className="hidden min-h-0 border-l border-line xl:col-start-2 xl:row-start-2 xl:block">
          <Activity />
        </div>
        <div className="flex flex-col border-line bg-panel lg:col-start-2 lg:row-span-3 lg:row-start-1 lg:min-h-0 lg:overflow-y-auto lg:border-l xl:col-start-3">
          <OrderPanel key={marketId} market={market} price={prices[marketId]?.price} busy={!!here} />
          <div className="mt-auto border-t border-line">
            <AccountPanel />
          </div>
        </div>
        <div className="min-h-64 min-w-0 border-t border-line bg-panel lg:col-start-1 lg:row-start-3 lg:min-h-0 xl:col-span-2">
          <Tables />
        </div>
      </main>
    </div>
  );
}
