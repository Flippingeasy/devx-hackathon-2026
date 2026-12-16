// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { CampaignEngine, ProtocolSettings, buildEpoch } from "devx-hackathon-2026-off-chain";
//
// Node-only helpers (reading configuration from the environment, building a
// wallet from it, persisting the deployments) live behind the
// "devx-hackathon-2026-off-chain/node" subpath so they never reach a browser
// bundle.
export * from "./engine/audit.js";
export * from "./engine/bits.js";
export * from "./engine/bounty.js";
export * from "./engine/builders.js";
export * from "./engine/data.js";
export * from "./engine/engine.js";
export * from "./engine/merkle.js";
export * from "./engine/rewards.js";
export * from "./engine/script.js";
export * from "./engine/snapshots.js";
export * from "./engine/terms.js";
export * from "./engine/vesting.js";
export * from "./settings.js";
