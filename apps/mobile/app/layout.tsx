import type { Metadata } from "next";
import { ServiceWorker } from "./service-worker";
import { themeScript } from "../../../wallet-ui/themeScript";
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
