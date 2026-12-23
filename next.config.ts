import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The app has no backend: every page is static and all chain access runs in the browser.
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  // Set when the site is served from a subfolder, such as /arc-payment-link on GitHub Pages.
  basePath: process.env.NEXT_PUBLIC_BASE_PATH || undefined,
  // Keep the build rooted in this project even if a parent folder has its own lockfile.
  turbopack: { root: __dirname },
};

export default nextConfig;
