import { afterEach, describe, expect, it, vi } from "vitest";

// The settings are read once, when the modules load: each test loads them afresh.
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("a hosted build", () => {
  it("reads the chain through its own proxy, offers no Koios, and takes no key from its settings", async () => {
    vi.stubEnv("VITE_PROVIDER", "hosted");
    vi.stubEnv("VITE_CHAIN_PATH", "");
    vi.stubEnv("VITE_DEMETER_API_KEY", "a-key-that-must-stay-unused");
    vi.stubEnv("VITE_BLOCKFROST_PROJECT_ID", "preprod-unused");
    const config = await import("./config");

    expect(config.HOSTED).toBe(true);
    expect(config.PROVIDER_KINDS).toEqual(["hosted", "blockfrost", "demeter"]);
    expect(config.CHAIN_PATH).toBe("/chain");
    expect(config.envConnection()).toEqual({ provider: "hosted", blockfrostProjectId: "", demeterApiKey: "" });
  });

  it("points a Blockfrost-style provider at the proxy on the site's origin", async () => {
    vi.stubEnv("VITE_PROVIDER", "hosted");
    vi.stubEnv("VITE_CHAIN_PATH", "api/chain/");
    vi.stubGlobal("window", { location: { origin: "https://sluice.example" } });
    const { createProvider, PROVIDER_NAMES, providerTitle } = await import("./chain");

    const provider = createProvider({ provider: "hosted", blockfrostProjectId: "", demeterApiKey: "" });
    const axios = (provider as unknown as { _axiosInstance: { defaults: { baseURL?: string; headers: object } } })
      ._axiosInstance;
    expect(axios.defaults.baseURL).toBe("https://sluice.example/api/chain");
    expect(JSON.stringify(axios.defaults.headers)).not.toContain("project_id");
    expect(`Preprod via ${PROVIDER_NAMES.hosted}`).toBe("Preprod via this site's proxy");
    expect(providerTitle("hosted")).toBe("Proxy");
  });
});

describe("any other build", () => {
  it("offers Koios, Blockfrost and Demeter, as before", async () => {
    vi.stubEnv("VITE_PROVIDER", "");
    vi.stubEnv("VITE_BLOCKFROST_PROJECT_ID", "");
    vi.stubEnv("VITE_DEMETER_API_KEY", "dev-key");
    const config = await import("./config");

    expect(config.HOSTED).toBe(false);
    expect(config.PROVIDER_KINDS).toEqual(["koios", "blockfrost", "demeter"]);
    expect(config.envConnection()).toEqual({ provider: "demeter", blockfrostProjectId: "", demeterApiKey: "dev-key" });
  });
});
