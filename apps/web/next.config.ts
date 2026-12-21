import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  // The wallet core is TypeScript source in the workspace.
  transpilePackages: ["@snap/utils"],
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
};

export default nextConfig;
