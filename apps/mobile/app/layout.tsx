import type { Metadata, Viewport } from "next";
import { ServiceWorker } from "./service-worker";
import { themeScript } from "../../../wallet-ui/themeScript";
import "../../../wallet-ui/wallet.css";

export const metadata: Metadata = {
  title: "Snap Wallet",
  description: "A private wallet for BNB Chain (BNB testnet)",
};

/** Edge to edge on notched phones (the wallet pads itself with the safe areas), with the bar in the theme's colour. */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#faeff7" },
    { media: "(prefers-color-scheme: dark)", color: "#190f19" },
  ],
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" data-theme="light" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>
        <ServiceWorker />
        {children}
      </body>
    </html>
  );
}
