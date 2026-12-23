import type { NextConfig } from "next";

const PAGE_EXTENSIONS = ["tsx", "ts", "jsx", "js"];

const nextConfig: NextConfig = {
  // `page.dev.tsx` is a route on the development server only; a build never sees it.
  pageExtensions: process.env.NODE_ENV === "development" ? ["dev.tsx", ...PAGE_EXTENSIONS] : PAGE_EXTENSIONS,
  output: "standalone",
  reactCompiler: true,
  serverExternalPackages: ["better-sqlite3"],
  async headers() {
    return [
      {
        // Browsers check for a new worker on every load; never answer from a cache.
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self'" },
        ],
      },
    ];
  },
};

export default nextConfig;
