import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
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
        ],
      },
    ];
  },
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
