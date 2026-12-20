"use client";

import dynamic from "next/dynamic";

// Wallet state, the encryption library and the chart only exist in the browser.
const loading = () => <p className="p-6 text-sm text-muted">Loading…</p>;
const Shell = (page: "trade" | "funds") =>
  dynamic(
    async () => {
      const [{ Providers }, { Header }, body] = await Promise.all([
        import("./providers"),
        import("./header"),
        page === "trade" ? import("./trade-app").then((m) => m.TradeApp) : import("./funds-app").then((m) => m.FundsApp),
      ]);
      const Body = body;
      return function App() {
        return (
          <Providers>
            <Header />
            <Body />
          </Providers>
        );
      };
    },
    { ssr: false, loading },
  );

export const TradePage = Shell("trade");
export const FundsPage = Shell("funds");
