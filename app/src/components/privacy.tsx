"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Address, Hex } from "viem";
import { useConnection } from "wagmi";
import { getWalletClient } from "wagmi/actions";

import { chainId } from "@/lib/deployment";
import { decryptOwn, getEncryptor, restorePermit, signPermit, type Permit } from "@/lib/fhevm";
import { config } from "@/lib/wagmi";

type Privacy = {
  /** "public" shows the page the way everyone else sees this wallet. */
  view: "yours" | "public";
  setView: (view: "yours" | "public") => void;
  permit: Permit | null;
  unlock: () => Promise<void>;
};

const PrivacyContext = createContext<Privacy | null>(null);

export function usePrivacy() {
  const value = useContext(PrivacyContext);
  if (!value) throw new Error("usePrivacy needs a PrivacyProvider");
  return value;
}

export function PrivacyProvider({ children }: { children: ReactNode }) {
  const { address } = useConnection();
  const [view, setView] = useState<Privacy["view"]>("yours");
  const [held, setHeld] = useState<{ user: Address; permit: Permit } | null>(null);

  useEffect(() => {
    if (!address) return;
    let current = true;
    // Loading the encryption library and Zama's public key takes a while the first time, so start
    // before the trader needs it. A failure here shows up again, with a message, on first use.
    getEncryptor().ready.catch(() => {});
    restorePermit(address).then((permit) => {
      if (current && permit) setHeld({ user: address, permit });
    });
    return () => {
      current = false;
    };
  }, [address]);

  const unlock = useCallback(async () => {
    if (!address) throw new Error("Connect a wallet first");
    const signer = await getWalletClient(config, { account: address, chainId });
    setHeld({ user: address, permit: await signPermit(address, signer) });
  }, [address]);

  // A permit belongs to one wallet. After switching wallets the old one must not be used.
  const permit = held && held.user === address ? held.permit : null;
  const value = useMemo(() => ({ view, setView, permit, unlock }), [view, permit, unlock]);
  return <PrivacyContext value={value}>{children}</PrivacyContext>;
}

const ZERO = `0x${"0".repeat(64)}`;
// Ciphertexts never change, so each one is decrypted once per page load.
const cache = new Map<string, bigint | boolean>();

/** Decrypts the connected wallet's own values. Returns undefined for a value not known yet. */
export function useSecrets(contract: Address, handles: readonly Hex[]) {
  const { address } = useConnection();
  const { permit } = usePrivacy();
  const wanted = [...new Set(handles)].filter((h) => h !== ZERO).sort();
  const keyOf = (handle: Hex) => `${address}:${handle}`;

  const query = useQuery({
    queryKey: ["secrets", address, contract, wanted],
    enabled: permit !== null && wanted.length > 0,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    retry: 2,
    queryFn: async () => {
      const missing = wanted.filter((h) => !cache.has(keyOf(h)));
      if (missing.length > 0) {
        const values = await decryptOwn(permit!, contract, missing);
        missing.forEach((h, i) => cache.set(keyOf(h), values[i]!));
      }
      return new Map(wanted.map((h) => [h, cache.get(keyOf(h))!]));
    },
  });

  const get = (handle: Hex | undefined) => {
    if (!handle || !permit) return undefined;
    if (handle === ZERO) return 0n;
    return query.data?.get(handle);
  };
  return {
    uint: (handle: Hex | undefined) => get(handle) as bigint | undefined,
    bool: (handle: Hex | undefined) => get(handle) as boolean | undefined,
    error: query.error,
    /** Changes whenever new values have been decrypted. */
    version: `${address}:${permit ? 1 : 0}:${query.dataUpdatedAt}`,
  };
}

/** A value that only its owner can read. */
export function Secret({ children, handle, width = "4rem" }: { children: ReactNode | undefined; handle?: Hex; width?: string }) {
  const { view, permit } = usePrivacy();
  if (view === "public") {
    return (
      <span
        className="sealed"
        style={{ width }}
        role="img"
        aria-label="Encrypted"
        title={handle ? `On-chain, everyone else sees only ciphertext ${handle}` : "Encrypted on-chain"}
      />
    );
  }
  // `false` comes from `known && value` while a value is still being decrypted.
  if (children === undefined || children === null || children === false) {
    return (
      <span
        className={`sealed opacity-40 ${permit ? "animate-pulse" : ""}`}
        style={{ width }}
        role="img"
        aria-label={permit ? "Decrypting" : "Locked"}
        title={permit ? "Decrypting" : "Unlock to read your own value"}
      />
    );
  }
  return <>{children}</>;
}
