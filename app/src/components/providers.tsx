"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { WagmiProvider } from "wagmi";

import { config } from "@/lib/wagmi";
import { AccountProvider } from "./account";
import { PrivacyProvider } from "./privacy";
import { ToastProvider } from "./toasts";
import { TransferProvider } from "./transfer";

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={config}>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <PrivacyProvider>
            <AccountProvider>
              <TransferProvider>{children}</TransferProvider>
            </AccountProvider>
          </PrivacyProvider>
        </ToastProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
