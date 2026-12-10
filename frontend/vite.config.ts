import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig({
  plugins: [
    react(),
    // Mesh's serialization libraries import Node built-ins (crypto, buffer,
    // stream, ...) and expect `Buffer` and `process` globals; this supplies
    // their browser versions.
    nodePolyfills(),
  ],
  // Read VITE_BLOCKFROST_PROJECT_ID from the repository root, next to the
  // project's other connection settings, or from the shell environment.
  envDir: "..",
  resolve: {
    // The off-chain library is linked from ../off-chain, outside this
    // directory. Resolve these from here when its modules import them: one
    // copy of Mesh for the library and the app, and the polyfill shims the
    // plugin injects into every module.
    dedupe: ["@meshsdk/core", "vite-plugin-node-polyfills"],
  },
});
