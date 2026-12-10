import { describe, expect, it } from "vitest";

import { checkDeployment } from "./deployment";
import raw from "./deployment.json";
import { ENGINE_ADDRESS, ENGINE_HASH, OWNER } from "./testing";

const settings = { policyId: "ab".repeat(28), tokenName: "", address: ENGINE_ADDRESS };

const EMPTY = {
  network: "preprod",
  engine: { address: "", scriptHash: "", referenceScript: null },
  settings: { policyId: "", tokenName: "", address: "" },
};

describe("deployment config", () => {
  it("treats empty values as not deployed, without complaint", () => {
    const status = checkDeployment(EMPTY);
    expect(status.engineReady).toBe(false);
    expect(status.settingsReady).toBe(false);
    expect(status.problems).toEqual([]);
  });

  it("ships a deployment file with nothing wrong in it", () => {
    const status = checkDeployment(raw);
    expect(status.problems).toEqual([]);
    // Either nothing is filled in yet, or the engine and its Settings both are.
    expect(status.engineReady).toBe(status.settingsReady);
  });

  it("accepts a preprod script address and derives its hash", () => {
    const status = checkDeployment({ network: "preprod", engine: { address: ENGINE_ADDRESS, scriptHash: "" }, settings });
    expect(status.engineReady).toBe(true);
    expect(status.settingsReady).toBe(true);
    expect(status.deployment.engine.scriptHash).toBe(ENGINE_HASH);
    expect(status.deployment.engine.referenceScript).toBeNull();
  });

  it("reads the optional reference script, and refuses a malformed one", () => {
    const ref = { txHash: "AB".repeat(32), outputIndex: 0 };
    const status = checkDeployment({ engine: { address: ENGINE_ADDRESS, referenceScript: ref }, settings });
    expect(status.deployment.engine.referenceScript).toEqual({ txHash: "ab".repeat(32), outputIndex: 0 });
    expect(status.problems).toEqual([]);
    const bad = checkDeployment({ engine: { address: ENGINE_ADDRESS, referenceScript: { txHash: "ab", outputIndex: -1 } } });
    expect(bad.deployment.engine.referenceScript).toBeNull();
    expect(bad.problems[0]).toMatch(/reference script/);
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
