"use client";
// Round icons for coins and apps, from images.ts. If an image fails to load, a lettered circle in the given
// colour takes its place, so a slow or blocked host never leaves a hole.
import { useState } from "react";
import { Lock } from "lucide-react";

import { appImages, coinImages, type ImageAsset } from "./images";

function Round({
  asset,
  size,
  fallback,
  fallbackBg,
  label,
}: {
  asset?: ImageAsset;
  size: number;
  fallback: string;
  fallbackBg: string;
  label: string;
}) {
  const [failed, setFailed] = useState(false);
  const style = { width: size, height: size, background: asset && !failed ? asset.bg ?? "transparent" : fallbackBg };
  return (
    <span className="roundIcon" style={style} aria-hidden title={label}>
      {asset && !failed ? (
        <img
          src={asset.url}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          style={{ padding: asset.pad ? size * asset.pad : 0, filter: asset.invert ? "brightness(0) invert(1)" : undefined }}
        />
      ) : (
        <b style={{ fontSize: Math.round(size * 0.42) }}>{fallback}</b>
      )}
    </span>
  );
}

/**
 * A coin or token by ticker (BTC, USDC, NVDA…). `lock` adds the mint lock badge of a private (encrypted) balance;
 * `raised` sits it on the page like a coin, with a small wall under it (direction C).
 */
export function TokenIcon({
  symbol,
  size = 36,
  color = "#686a6e",
  lock = false,
  raised = false,
}: {
  symbol: string;
  size?: number;
  color?: string;
  lock?: boolean;
  raised?: boolean;
}) {
  const s = symbol.split("-")[0]!.toUpperCase();
  const icon = <Round asset={coinImages[s]} size={size} fallback={s[0] ?? "?"} fallbackBg={color} label={s} />;
  if (!lock && !raised) return icon;
  return (
    <span className={`coinIcon${raised ? " raised" : ""}`} style={{ width: size, height: size }}>
      {icon}
      {lock && (
        <span className="lockDot" aria-hidden>
          <Lock size={11} strokeWidth={2.8} />
        </span>
      )}
    </span>
  );
}

/** A protocol or app by its catalog id; `null` when there is no logo (the caller draws its own mark). */
export function hasAppImage(id: string) {
  return id in appImages;
}
export function AppImage({ id, name, size = 40 }: { id: string; name: string; size?: number }) {
  return <Round asset={appImages[id]} size={size} fallback={name[0] ?? "?"} fallbackBg="#686a6e" label={name} />;
}
