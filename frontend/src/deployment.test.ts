import { describe, expect, it } from "vitest";

import { checkDeployment } from "./deployment";
import raw from "./deployment.json";
import { ENGINE_ADDRESS, ENGINE_HASH, OWNER } from "./testing";

const settings = { policyId: "ab".repeat(28), tokenName: "", address: ENGINE_ADDRESS };

describe("deployment config", () => {
  it("treats the placeholders as not deployed, without complaint", () => {
    const status = checkDeployment(raw);
    expect(status.engineReady).toBe(false);
    expect(status.settingsReady).toBe(false);
    expect(status.problems).toEqual([]);
  });

  it("accepts a preprod script address and derives its hash", () => {
    const status = checkDeployment({ network: "preprod", engine: { address: ENGINE_ADDRESS, scriptHash: "" }, settings });
    expect(status.engineReady).toBe(true);
    expect(status.settingsReady).toBe(true);
    expect(status.deployment.engine.scriptHash).toBe(ENGINE_HASH);
  });

  it("refuses a key address, a hash that does not match, and another network", () => {
    expect(checkDeployment({ engine: { address: OWNER } }).problems).toHaveLength(1);
    expect(checkDeployment({ engine: { address: ENGINE_ADDRESS, scriptHash: "00".repeat(28) } }).engineReady).toBe(
      false,
    );
    const mainnet = checkDeployment({ network: "mainnet", engine: { address: ENGINE_ADDRESS } });
    expect(mainnet.engineReady).toBe(false);
    expect(mainnet.problems[0]).toMatch(/preprod only/);
  });
});
