import type { Metadata } from "next";

import { FundsPage } from "@/components/client-app";

export const metadata: Metadata = { title: "Funds" };

export default function Page() {
  return <FundsPage />;
}
