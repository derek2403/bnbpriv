"use client";

import dynamic from "next/dynamic";

// Wallet state, the encryption library and the chart only exist in the browser.
export const TradePage = dynamic(
  async () => {
    const [{ Providers }, { Terminal }] = await Promise.all([import("./providers"), import("./terminal")]);
    return function App() {
      return (
        <Providers>
          <Terminal />
        </Providers>
      );
    };
  },
  { ssr: false, loading: () => <div className="grid min-h-dvh place-items-center text-sm text-muted">Loading…</div> },
);
