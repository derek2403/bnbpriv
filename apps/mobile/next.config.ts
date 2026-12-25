import path from "node:path";
import type { NextConfig } from "next";
import { siteDomain } from "../../wallet-ui/site.ts";
import { syncSharedPublic } from "../shared/sync-public.mjs";

// Logos and other files every app serves live once in apps/shared/public; copy them into public/ (git ignores the copies).
syncSharedPublic(__dirname);

const nextConfig: NextConfig = {
  devIndicators: false,
  // The domain the apps live on (wallet-ui/site.ts), inlined into the code at build time: SNAP_DOMAIN=example.com
  // next build. Unset means the default. A value that isn't a domain name fails here.
  env: { SNAP_DOMAIN: siteDomain(process.env.SNAP_DOMAIN) },
  // A self-contained server for the Docker image (apps/mobile/Dockerfile); the monorepo root is traced so the shared
  // wallet UI and the wallet core are included.
  output: "standalone",
  outputFileTracingRoot: path.join(__dirname, "../.."),
  // The wallet core is TypeScript source in the workspace.
  transpilePackages: ["@snap/utils"],
  cacheComponents: true,
  // Zama's encryption runs multi-threaded only when the page is cross-origin isolated. "credentialless" (not
  // "require-corp") keeps third-party logos loading; Safari ignores it and encrypts single-threaded, which still works.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "credentialless" },
          // No other site may show the wallet in a frame (a hidden frame could trick a tap onto Confirm).
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          // Links out (explorers, protocol sites) don't tell the other site which page they came from.
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
      // Zama's key mirror changes only when Zama rotates the key.
      { source: "/zama-keys/:path*", headers: [{ key: "Cache-Control", value: "public, max-age=86400" }] },
    ];
  },
  partialPrefetching: true,
  turbopack: {
    root: path.join(__dirname, "../.."),
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
