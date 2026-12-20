"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { WagmiProvider } from "wagmi";

import { config } from "@/lib/wagmi";
import { PrivacyProvider } from "./privacy";
import { ToastProvider } from "./toasts";

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={config}>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <PrivacyProvider>{children}</PrivacyProvider>
        </ToastProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
