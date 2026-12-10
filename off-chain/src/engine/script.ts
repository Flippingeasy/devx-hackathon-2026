import {
  applyParamsToScript,
  type PlutusScript,
  resolveScriptHash,
  serializePlutusScript,
} from "@meshsdk/core";
import { vestingScript } from "@contracts-library/meshjs";

import { bundledBlueprint } from "../blueprint.generated.js";
import { blake2b } from "./merkle.js";

// The engine validator: one script whose spend handler guards campaign and
// shard UTxOs and whose mint handler issues the campaign NFT and the shard
// tokens, so its hash is both the address's payment credential and the policy
// id. Its parameters bind it to one Settings instance and to the
// contracts-library linear vesting script:
//
//   engine(settings_policy: PolicyId, settings_token_name: AssetName, vesting_hash: ScriptHash)
//
// The compiled code comes from the blueprint bundled at build time from
// ../blueprint/plutus.json (scripts/bundle-blueprint.mjs). Pure: no Node-only
// dependencies, so it is safe to import in a browser.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields read here are named; the index signatures tolerate the many other
 * fields a real plutus.json carries.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The compiled code of a validator, found by its "<validator>.<purpose>"
 * suffix (Aiken prefixes titles with the module name, e.g.
 * "engine.engine.spend"), so the lookup does not depend on the file name.
 */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

/**
 * The unparameterised engine code from a blueprint. The spend and mint
 * handlers are one script, so either title gives the same code.
 */
export function engineCompiledCode(blueprint: Blueprint | null = bundledBlueprint): string {
  if (blueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return findValidator(blueprint, "engine.spend");
}

/**
 * Hash of the contracts-library linear vesting script that claims pay into.
 * For `@contracts-library/meshjs` 0.2.0 it is
 * 22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1.
 */
export const VESTING_HASH: string = resolveScriptHash(vestingScript().code, LANGUAGE_VERSION);

/** The validator's parameters. */
export type EngineScriptParams = {
  /** Policy id of the Settings NFT. */
  settingsPolicy: string;
  /** Asset name (hex) of the Settings NFT. */
  settingsTokenName: string;
  /** Linear vesting script hash; defaults to the library's. */
  vestingHash?: string;
};

/** The parameterised engine script and what derives from it. */
export type EngineScript = {
  /** The script, double-CBOR-encoded, as Mesh parts take it. */
  script: PlutusScript;
  /** Script hash: the policy id of the campaign NFT and shard tokens. */
  hash: string;
  /** Enterprise address of the script on the given network. */
  address: string;
  networkId: number;
  params: Required<EngineScriptParams>;
};

/** Apply the parameters to the engine code and derive its hash and address. */
export function engineScript(
  params: EngineScriptParams,
  networkId: number,
  blueprint: Blueprint | null = bundledBlueprint,
): EngineScript {
  const full = { vestingHash: VESTING_HASH, ...params };
  const code = applyParamsToScript(engineCompiledCode(blueprint), [
    full.settingsPolicy,
    full.settingsTokenName,
    full.vestingHash,
  ]);
  const script: PlutusScript = { code, version: LANGUAGE_VERSION };
  return {
    script,
    hash: resolveScriptHash(code, LANGUAGE_VERSION),
    address: serializePlutusScript(script, undefined, networkId).address,
    networkId,
    params: full,
  };
}

/** `n` as a 2-byte big-endian integer, as `from_int_big_endian(n, 2)` writes it. */
function u16be(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0 || n > 0xffff) {
    throw new Error(`${n} does not fit in a u16`);
  }
  return n.toString(16).padStart(4, "0");
}

/**
 * The campaign id: blake2b_224(seed.tx_id ‖ u16be(seed.index)), 28 bytes. The
 * create transaction spends the seed, so no other campaign can have this id.
 */
export function campaignId(seed: { txHash: string; outputIndex: number }): string {
  if (!/^[0-9a-fA-F]{64}$/.test(seed.txHash)) {
    throw new Error(`Seed transaction id must be 32 bytes of hex: ${seed.txHash}`);
  }
  return blake2b(seed.txHash.toLowerCase() + u16be(seed.outputIndex), 28);
}

/** Asset name of a campaign's NFT: `#00 ‖ id`. */
export function nftName(id: string): string {
  return "00" + id;
}

/** Asset name of a campaign's shard tokens: `#01 ‖ id`. */
export function shardTokenName(id: string): string {
  return "01" + id;
}

/** Mesh unit (policy id + asset name) of a reward asset; ada is "lovelace". */
export function assetUnit(policyId: string, assetName: string): string {
  return policyId === "" ? "lovelace" : policyId + assetName;
}
