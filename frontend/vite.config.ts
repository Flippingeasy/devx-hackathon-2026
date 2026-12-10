/// <reference types="vitest/config" />
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin, type ProxyOptions, searchForWorkspaceRoot } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

const PREPROD_KOIOS = "https://preprod.koios.rest";
const EPOCHS_DIR = fileURLToPath(new URL("./public/epochs", import.meta.url));
/** The off-chain library's build, which the app imports through a file: link. */
const OFF_CHAIN_DIST = fileURLToPath(new URL("../off-chain/dist", import.meta.url));

/**
 * Packages the app and the linked off-chain library both import. Each resolves
 * from the app's node_modules, so the bundle holds one copy of each rather than
 * a second from ../off-chain/node_modules. @meshsdk/common and
 * @meshsdk/core-cst are left out on purpose: @meshsdk/core 2.0.1 itself
 * depends on @meshsdk/provider 1.9.2, which keeps its own 1.9.2 copies of those
 * two, and forcing it onto 2.0.1 would run the provider against code it was
 * not released with.
 */
const SHARED_PACKAGES = [
  "@meshsdk/core",
  "@meshsdk/transaction",
  "@meshsdk/wallet",
  "@meshsdk/provider",
  "@contracts-library/meshjs",
];

/**
 * Public Koios sends no CORS headers on its responses, so the browser reaches
 * it through the dev server at /koios. The proxy drops whatever Authorization
 * header the browser sent and, when KOIOS_API_KEY is set, adds that key, so the
 * key never reaches the browser.
 */
function koiosProxy(target: string, apiKey: string): Record<string, ProxyOptions> {
  const host = new URL(target).hostname;
  if (host === "api.koios.rest") {
    throw new Error("KOIOS_URL points at Koios mainnet; this app runs on preprod only.");
  }
  return {
    "/koios": {
      target,
      changeOrigin: true,
      rewrite: (path) => path.replace(/^\/koios/, ""),
      configure: (proxy) => {
        proxy.on("proxyReq", (proxyReq) => {
          proxyReq.removeHeader("authorization");
          proxyReq.removeHeader("cookie");
          if (apiKey) proxyReq.setHeader("authorization", `Bearer ${apiKey}`);
        });
      },
    },
  };
}

/**
 * Serves /epochs/index.json: the epoch files in public/epochs, so the Claim
 * page can list them. A static host cannot list a folder, so the build writes
 * the same index into dist/.
 */
function epochIndex(): Plugin {
  const listing = () => {
    const files = existsSync(EPOCHS_DIR)
      ? readdirSync(EPOCHS_DIR)
          .filter((name) => name.endsWith(".json") && name !== "index.json")
          .sort()
      : [];
    return JSON.stringify({ files }, null, 2);
  };
  const serve = (
    _req: unknown,
    res: { setHeader(name: string, value: string): void; end(body: string): void },
  ) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    res.end(listing());
  };
  return {
    name: "epoch-index",
    configureServer(server) {
      server.middlewares.use("/epochs/index.json", serve);
    },
    configurePreviewServer(server) {
      server.middlewares.use("/epochs/index.json", serve);
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "epochs/index.json", source: listing() });
    },
  };
}

export default defineConfig(({ mode }) => {
  // Every variable, not only VITE_ ones: the Koios settings stay on the server.
  const env = loadEnv(mode, process.cwd(), "");
  const proxy = koiosProxy(env.KOIOS_URL?.trim() || PREPROD_KOIOS, env.KOIOS_API_KEY?.trim() ?? "");
  const allowedHosts = (env.DEV_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);

  return {
    plugins: [
      react(),
      // Mesh and the Cardano libraries under it expect Node's Buffer, process
      // and crypto in the browser.
      nodePolyfills({ globals: { Buffer: true, global: true, process: true } }),
      epochIndex(),
    ],
    resolve: { dedupe: SHARED_PACKAGES },
    server: {
      host: "0.0.0.0",
      port: 5173,
      strictPort: true,
      allowedHosts,
      proxy,
      // The linked off-chain build sits outside this folder; serve it too.
      fs: { allow: [searchForWorkspaceRoot(process.cwd()), OFF_CHAIN_DIST] },
    },
    preview: { host: "0.0.0.0", port: 4173, strictPort: true, allowedHosts, proxy },
    build: {
      target: "es2022",
      // The Cardano libraries are large; one chunk of several MB is expected.
      chunkSizeWarningLimit: 12_000,
    },
    test: {
      environment: "node",
      include: ["src/**/*.test.ts"],
    },
  };
});
