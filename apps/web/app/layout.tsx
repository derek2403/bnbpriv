import type { Metadata } from "next";

import "../../../wallet-ui/wallet.css";

export const metadata: Metadata = {
  title: "Snap Wallet",
  description: "Snap wallet preview with demo accounts",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
