import type { NextConfig } from "next";
import { extractAllowedDevOriginHosts } from "./src/lib/server/apiGuard";

const allowedDevOrigins = extractAllowedDevOriginHosts();

const nextConfig: NextConfig = {
  /* config options here */
  ...(allowedDevOrigins.length > 0 ? { allowedDevOrigins } : {}),
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    // Security-advisory upgrade mode for agent-driven Next.js upgrades.
    agentUpgrade: "security",
  },
  turbopack: {
    // Anchor Turbopack's root at THIS package so Next stops warning that it is
    // resolving package-lock.json from an ancestor outside the Git root (bug #19);
    // Next transpiles this config in a CJS context where __dirname is defined.
    root: __dirname,
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
