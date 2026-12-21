import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The Docker image runs Next's self-contained server. Everywhere else `next start` is used.
  output: process.env.BUILD_STANDALONE ? "standalone" : undefined,
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  async redirects() {
    return [{ source: "/funds", destination: "/trade", permanent: false }];
  },
  async headers() {
    return [
      {
        // Cross-origin isolation lets the encryption library use several threads.
        source: "/:path*",
        headers: [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "require-corp" },
        ],
      },
    ];
  },
};

export default nextConfig;
