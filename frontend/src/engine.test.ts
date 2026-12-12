import { engineScript, hasBundledBlueprint } from "devx-hackathon-2026-off-chain";
import { describe, expect, it } from "vitest";

import { checkDeployment } from "./deployment";
import raw from "./deployment.json";
import { engineStatus } from "./engine";
import { ENGINE_ADDRESS } from "./testing";

const settings = { policyId: "ab".repeat(28), tokenName: "", address: ENGINE_ADDRESS };

describe("engine status", () => {
  it("is not ready without a deployment", () => {
    expect(engineStatus(checkDeployment({})).ready).toBe(false);
  });

  it.runIf(!hasBundledBlueprint())("says when the build carries no engine script", () => {
    const status = engineStatus(checkDeployment({ engine: { address: ENGINE_ADDRESS }, settings }));
    expect(status.ready).toBe(false);
    if (!status.ready) expect(status.reason).toMatch(/blueprint/);
  });

  it.runIf(hasBundledBlueprint())("is ready for the bundled script's own address, and only that", () => {
    const script = engineScript({ settingsPolicy: settings.policyId, settingsTokenName: settings.tokenName }, 0);
    expect(engineStatus(checkDeployment({ engine: { address: script.address }, settings })).ready).toBe(true);
    const other = engineStatus(checkDeployment({ engine: { address: ENGINE_ADDRESS }, settings }));
    expect(other.ready).toBe(false);
    if (!other.ready) expect(other.reason).toMatch(/not the one deployed/);
  });

  // Ties the deployment on record to the sources: the bundled blueprint is
  // what they compile to, and with the recorded Settings it must hash to the
  // recorded engine. An empty record has nothing to compare.
  it.runIf(hasBundledBlueprint())("finds the recorded deployment to be the script this build compiles to", () => {
    const deployment = checkDeployment(raw);
    if (!deployment.engineReady) return;
    const status = engineStatus(deployment);
    expect(status.ready ? "" : status.reason).toBe("");
  });
});
