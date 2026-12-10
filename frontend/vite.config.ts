import { readFileSync } from "node:fs";

import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The network the app runs against, from the committed launchpad record.
const { network } = JSON.parse(readFileSync(new URL("./launchpad.json", import.meta.url), "utf-8")) as {
  network: "preview" | "preprod" | "mainnet";
};

/**
 * The placeholder bearer token the app sends through the Koios proxy when no
 * Koios key is set (Mesh's KoiosProvider always sends one to a custom URL).
 * The proxy drops it, so Koios sees a keyless public-tier request. Keep it in
 * step with KOIOS_PROXY_NO_KEY in src/config.ts.
 */
const KOIOS_PROXY_NO_KEY = "rugproof-koios-proxy-no-key";

/**
 * `/koios/*` → Koios's public API for the network. Koios's public endpoint
 * sends no CORS headers to most browser origins, so the app reads it
 * same-origin through this proxy, which `vite preview` (`just frontend`) and
 * `vite dev` both run. A static host has no proxy: build with a provider key
 * for one (see ../README.md).
 */
const koiosProxy: Record<string, ProxyOptions> = {
  "/koios": {
    target: `https://${network === "mainnet" ? "api" : network}.koios.rest`,
    changeOrigin: true,
    rewrite: (path) => path.replace(/^\/koios/, "/api/v1"),
    configure: (proxy) => {
      proxy.on("proxyReq", (proxyReq) => {
        // A server-to-server request: no browser origin to vouch for.
        proxyReq.removeHeader("origin");
        proxyReq.removeHeader("referer");
        if (proxyReq.getHeader("authorization") === `Bearer ${KOIOS_PROXY_NO_KEY}`) {
          proxyReq.removeHeader("authorization");
        }
      });
    },
  },
};

export default defineConfig({
  plugins: [
    react(),
    // Mesh's serialization libraries import Node built-ins (crypto, buffer,
    // stream, ...) and expect `Buffer` and `process` globals; this supplies
    // their browser versions.
    nodePolyfills(),
  ],
  // Read the VITE_* provider settings from the repository root, next to the
  // project's other connection settings, or from the shell environment.
  envDir: "..",
  server: { proxy: koiosProxy },
  preview: { proxy: koiosProxy },
  resolve: {
    // The off-chain library is linked from ../off-chain, outside this
    // directory. Resolve these from here when its modules import them: one
    // copy of Mesh for the library and the app, and the polyfill shims the
    // plugin injects into every module.
    dedupe: ["@meshsdk/core", "vite-plugin-node-polyfills"],
  },
});
