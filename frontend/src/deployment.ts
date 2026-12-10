// The preprod deployment the app talks to, read from ./deployment.json: the
// engine's address and script hash, the output holding the engine script as a
// reference script (optional), and the Settings instance the engine reads (the
// settings NFT and the address of the UTxO holding it, the off-chain library's
// `SettingsRef`).

import { deserializeAddress } from "@meshsdk/core";
import type { OutRef, SettingsRef } from "devx-hackathon-2026-off-chain";

import raw from "./deployment.json";

export type { SettingsRef };

export type Deployment = {
  network: "preprod";
  engine: {
    address: string;
    scriptHash: string;
    /**
     * An output holding the engine script as its reference script. Without
     * one, every transaction carries the script, and a claim fits fewer leaves.
     */
    referenceScript: OutRef | null;
  };
  settings: SettingsRef;
};

export type DeploymentStatus = {
  deployment: Deployment;
  /** The engine address is set and well formed. */
  engineReady: boolean;
  /** The Settings reference is set and well formed. */
  settingsReady: boolean;
  /** What is wrong with the values that are set. */
  problems: string[];
};

const HASH = /^[0-9a-f]{56}$/;
const TX_HASH = /^[0-9a-f]{64}$/;
const TOKEN_NAME = /^([0-9a-f]{2}){0,32}$/;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function scriptHashOf(address: string): string | null {
  try {
    return deserializeAddress(address).scriptHash || null;
  } catch {
    return null;
  }
}

/** `{ txHash, outputIndex }`, or null when absent; a problem when malformed. */
function outRef(value: unknown, problems: string[]): OutRef | null {
  if (value === undefined || value === null) return null;
  const ref = (typeof value === "object" ? value : {}) as Record<string, unknown>;
  const txHash = text(ref.txHash).toLowerCase();
  const { outputIndex } = ref;
  if (!TX_HASH.test(txHash) || typeof outputIndex !== "number" || !Number.isInteger(outputIndex) || outputIndex < 0) {
    problems.push("The engine reference script must be { txHash: 32 bytes of hex, outputIndex: a whole number }.");
    return null;
  }
  return { txHash, outputIndex };
}

export function checkDeployment(input: unknown): DeploymentStatus {
  const json = (typeof input === "object" && input !== null ? input : {}) as Record<string, any>;
  const problems: string[] = [];

  const network = text(json.network) || "preprod";
  if (network !== "preprod") problems.push(`deployment.json names ${network}; this app runs on preprod only.`);

  const engineAddress = text(json.engine?.address);
  let engineHash = text(json.engine?.scriptHash).toLowerCase();
  let engineReady = false;
  if (engineAddress) {
    const derived = engineAddress.startsWith("addr_test1") ? scriptHashOf(engineAddress) : null;
    if (!derived) {
      problems.push("The engine address is not a preprod script address.");
    } else if (engineHash && engineHash !== derived) {
      problems.push("The engine script hash does not match the engine address.");
    } else {
      engineHash = derived;
      engineReady = network === "preprod";
    }
  } else if (engineHash && !HASH.test(engineHash)) {
    problems.push("The engine script hash must be 28 bytes of hex.");
  }
  const referenceScript = outRef(json.engine?.referenceScript, problems);

  const settings: SettingsRef = {
    policyId: text(json.settings?.policyId).toLowerCase(),
    tokenName: text(json.settings?.tokenName).toLowerCase(),
    address: text(json.settings?.address),
  };
  let settingsReady = false;
  if (settings.policyId || settings.address) {
    if (!HASH.test(settings.policyId)) problems.push("The Settings policy id must be 28 bytes of hex.");
    else if (!TOKEN_NAME.test(settings.tokenName)) problems.push("The Settings token name must be hex, at most 32 bytes.");
    else if (!settings.address.startsWith("addr_test1")) problems.push("The Settings address must be a preprod address.");
    else settingsReady = network === "preprod";
  }

  return {
    deployment: {
      network: "preprod",
      engine: { address: engineAddress, scriptHash: engineHash, referenceScript },
      settings,
    },
    engineReady,
    settingsReady,
    problems,
  };
}

export const DEPLOYMENT: DeploymentStatus = checkDeployment(raw);

// The app reads the deployment once, at start. When deployment.json changes
// while the dev server runs, reload the page rather than patch it in place.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
