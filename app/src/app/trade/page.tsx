import type { Metadata } from "next";

import { TradePage } from "@/components/client-app";

export const metadata: Metadata = { title: "Trade" };

export default function Page() {
  return <TradePage />;
}
