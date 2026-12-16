import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  KoiosProvider,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import type { OutRef } from "./engine/data.js";
import { CampaignEngine } from "./engine/engine.js";
import type { HolderSource } from "./engine/snapshots.js";
import { chainTime, ProtocolSettings, type SettingsDeployment } from "./settings.js";

// Node-only helpers: reading configuration from the environment, persisting
// the deployments, and wiring up a provider + wallet. Importing this in a
// browser bundle would pull in `node:fs` (via dotenv); frontends import the
// package root ("." → the engine modules + ./settings), which already carries
// the bundled blueprint, and build their own BrowserWallet.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

// Koios names mainnet "api".
const koiosNetwork = (network: Network) => (network === "mainnet" ? "api" : network);

// How this project reaches the chain. The choice is driven by the shared
// ../.env, the cardano-init interface contract's connection seam, and the
// gitignored .env.local for keys:
//
//   • INDEXER_URL set → a local devnet is up (e.g. Yaci DevKit). Use a
//     YaciProvider against its Blockfrost-compatible API; no key is needed,
//     and the devnet's faucet (YACI_ADMIN_URL) can fund wallets.
//   • Otherwise CARDANO_PROVIDER picks one (blockfrost | demeter | koios),
//     else the first key present: BLOCKFROST_PROJECT_ID (Blockfrost), then
//     DEMETER_API_KEY (Demeter's Blockfrost-compatible API), and with neither,
//     Koios, whose public tier needs no key (KOIOS_API_KEY is optional).
export type ChainProvider = BlockfrostProvider | KoiosProvider | YaciProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; projectId: string }
  | { kind: "demeter"; url: string }
  | { kind: "koios"; network: Network; apiKey?: string };

export type EngineEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult =
  | { ok: true; env: EngineEnv }
  | { ok: false; missing: string[] };

const PROVIDERS = ["blockfrost", "demeter", "koios"] as const;

/**
 * Load configuration from the environment. Reads the given dotenv files (the
 * shared `../.env` for CARDANO_NETWORK + the infrastructure connection
 * details, and the gitignored `.env.local` for secrets) without overriding
 * anything already set in `process.env`.
 *
 * Requires MNEMONIC (or MNEMONIC_FILE) unless `wallet` is false (for commands that only read the
 * chain). CARDANO_NETWORK is optional (preview | preprod | mainnet; default
 * preview). A chosen provider needs its key, except Koios.
 */
export function loadEnv(
  envFiles = ["../.env", ".env.local", ".env"],
  options: { wallet?: boolean } = {},
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
  const env = (name: string) => (process.env[name] ?? "").trim();

  const network = (env("CARDANO_NETWORK") || "preview") as Network;
  const known = network in NETWORK_IDS;
  const missing: string[] = [];
  if (!known) missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");
  const net: Network = known ? network : "preview";

  let provider: ProviderConfig;
  const choice = env("CARDANO_PROVIDER").toLowerCase();
  if (env("INDEXER_URL")) {
    // The connection seam: a local devnet wins.
    provider = { kind: "yaci", url: env("INDEXER_URL"), adminUrl: env("YACI_ADMIN_URL") || undefined };
  } else if (choice && !(PROVIDERS as readonly string[]).includes(choice)) {
    missing.push(`CARDANO_PROVIDER (one of ${PROVIDERS.join("|")})`);
    provider = { kind: "koios", network: net };
  } else if (choice === "blockfrost" || (!choice && env("BLOCKFROST_PROJECT_ID"))) {
    if (!env("BLOCKFROST_PROJECT_ID")) missing.push("BLOCKFROST_PROJECT_ID");
    provider = { kind: "blockfrost", projectId: env("BLOCKFROST_PROJECT_ID") };
  } else if (choice === "demeter" || (!choice && env("DEMETER_API_KEY"))) {
    if (!env("DEMETER_API_KEY")) missing.push("DEMETER_API_KEY");
    provider = { kind: "demeter", url: demeterUrl(net, env("DEMETER_API_KEY")) };
  } else {
    provider = { kind: "koios", network: net, apiKey: env("KOIOS_API_KEY") || undefined };
  }

  // A signing wallet is needed in every mode, except to only read.
  // MNEMONIC_FILE names a file holding it, as container secrets are given.
  const secret = env("MNEMONIC_FILE");
  let mnemonic = env("MNEMONIC");
  if (secret && options.wallet !== false) {
    if (mnemonic) throw new Error("Set MNEMONIC or MNEMONIC_FILE, not both");
    mnemonic = readFileSync(secret, "utf-8").trim();
  }
  if (!mnemonic && options.wallet !== false) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network: net,
      networkId: NETWORK_IDS[net],
      provider,
      mnemonic: mnemonic ? mnemonic.split(/\s+/) : [],
    },
  };
}

/**
 * Where a provider's holder lists come from: Blockfrost and Demeter serve
 * Blockfrost's, Koios its own, and a devnet indexer is asked for Blockfrost's
 * and then Koios's.
 */
export function holderSources(config: ProviderConfig): HolderSource[] {
  switch (config.kind) {
    case "blockfrost":
    case "demeter":
      return ["blockfrost"];
    case "koios":
      return ["koios"];
    case "yaci":
      return ["blockfrost", "koios"];
  }
}

/** The network's name as files record it: "devnet" for a local devnet. */
export function networkName(env: EngineEnv): string {
  return env.provider.kind === "yaci" ? "devnet" : env.network;
}

/** A short name for the provider, for status output. */
export function describeProvider(config: ProviderConfig): string {
  switch (config.kind) {
    case "yaci":
      return `Yaci devnet at ${config.url}`;
    case "blockfrost":
      return "Blockfrost";
    case "demeter":
      return "Demeter (Blockfrost-compatible)";
    case "koios":
      return config.apiKey ? "Koios (with API key)" : "Koios (public tier)";
  }
}

/** Construct the chain provider described by the resolved environment. */
export function createProvider(config: ProviderConfig): ChainProvider {
  switch (config.kind) {
    case "yaci":
      // Two-arg form wires up the faucet/topup admin API when available.
      return config.adminUrl ? new YaciProvider(config.url, config.adminUrl) : new YaciProvider(config.url);
    case "blockfrost":
      // A project id selects the hosted API; its prefix names the network.
      return new BlockfrostProvider(config.projectId);
    case "demeter":
      // A URL (not a project id) selects Mesh's custom-endpoint mode.
      return new BlockfrostProvider(config.url);
    case "koios":
      // Without a token Koios serves its public tier.
      return config.apiKey
        ? new KoiosProvider(koiosNetwork(config.network), config.apiKey)
        : new KoiosProvider(koiosNetwork(config.network), undefined as unknown as string);
  }
}

/**
 * The network to build for. A public network is known by name. A local
 * devnet is described as a `customNetwork` with its own slot clock (it
 * restarts with a new genesis): its slot length and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), and its start from
 * the latest block's time and slot.
 */
export async function resolveNetwork(env: EngineEnv, provider: ChainProvider): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/**
 * Where the Settings deployment is persisted. It names public chain data (a
 * seed UTxO and a key hash), so committing it is safe; it is per network, and
 * a reset devnet needs a fresh `just settings-init`.
 */
export const DEPLOYMENT_FILE = "settings.json";

/** Where the engine's reference script is recorded (public chain data, per network). */
export const ENGINE_FILE = "engine.json";

/** What `deploy-ref` records. */
export type EngineDeployment = {
  /** The output holding the engine script as a reference script. */
  referenceScript?: OutRef;
  /** The Settings policy the script was parameterised with, to catch a stale file. */
  settingsPolicy?: string;
  /**
   * The hash of the script published there. A new validator, or new
   * parameters, change it; a record whose hash is not the engine's is ignored.
   */
  engineHash?: string;
};

export function loadDeployment(path = DEPLOYMENT_FILE): SettingsDeployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as SettingsDeployment;
}

export function saveDeployment(deployment: SettingsDeployment, path = DEPLOYMENT_FILE): void {
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}

export function loadEngineDeployment(path = ENGINE_FILE): EngineDeployment {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf-8")) as EngineDeployment;
}

export function saveEngineDeployment(deployment: EngineDeployment, path = ENGINE_FILE): void {
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}

/**
 * Wire up a provider (per the environment) and a mnemonic-backed MeshWallet.
 * The wallet is initialized and ready to use.
 */
export async function createWalletFromEnv(env: EngineEnv): Promise<{
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  // The wallet and the engine share this one provider object on purpose:
  // MeshWallet reads its UTxOs through the provider's shared cache (kept for
  // 10 s), and a submit clears that cache, so the next build sees the UTxOs
  // the last one spent as gone.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();
  return { wallet, provider };
}

/**
 * Wire up the provider, the wallet, the Settings instance in `deployment`, and
 * a CampaignEngine bound to it (using the reference script in `engine` when
 * there is one). Backend convenience; a frontend constructs ProtocolSettings /
 * CampaignEngine directly with its own wallet.
 */
export async function createEngineFromEnv(options: {
  env: EngineEnv;
  deployment: SettingsDeployment;
  engine?: EngineDeployment;
}): Promise<{
  engine: CampaignEngine;
  settings: ProtocolSettings;
  wallet: MeshWallet;
  provider: ChainProvider;
  network: NetworkInput;
}> {
  const { env, deployment } = options;
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);

  const settings = new ProtocolSettings({ provider, wallet, network, deployment });
  // Use the recorded reference script only if it holds this engine: a record
  // with the script's hash must match it, an older one the Settings policy.
  const plain = new CampaignEngine({ provider, network, wallet, settings: settings.ref });
  const recorded = options.engine ?? {};
  const current =
    recorded.engineHash !== undefined
      ? recorded.engineHash === plain.engine.hash
      : recorded.settingsPolicy === undefined || recorded.settingsPolicy === settings.ref.policyId;
  const engine =
    recorded.referenceScript !== undefined && current
      ? new CampaignEngine({
          provider,
          network,
          wallet,
          settings: settings.ref,
          referenceScript: recorded.referenceScript,
        })
      : plain;
  return { engine, settings, wallet, provider, network };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). Indexers
 * return 404 for a not-yet-included tx, so errors are retried. With `address`,
 * also wait until that address lists the tx's outputs: a public indexer can
 * serve a tx before its address index catches up, and the next command would
 * see a stale wallet.
 */
export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  address?: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    await wait(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/** A claim that will never land, because another transaction spent its shard first. */
export class ShardSpent extends Error {
  constructor(txHash: string) {
    super(`tx ${txHash} cannot land: another transaction spent its shard first`);
    this.name = "ShardSpent";
  }
}

/**
 * Wait until a submitted claim is on chain, as `waitForTx` does, when other
 * operators may be claiming from the same shards: `spent` are the shard
 * outputs the claim spends, at the engine's address `engine`. Two things
 * differ. A claim that landed counts as seen even if someone has already spent
 * the shard output it made. And once a shard output is gone and the claim is
 * still unknown after a few more reads, it throws `ShardSpent` rather than wait
 * out the time.
 */
export async function waitForClaim(
  provider: Pick<ChainProvider, "fetchUTxOs" | "fetchAddressUTxOs">,
  txHash: string,
  options: { engine: string; payer: string; spent: OutRef[]; timeoutMs?: number; everyMs?: number },
): Promise<void> {
  const { engine, payer, spent, timeoutMs = 180_000, everyMs = 2000 } = options;
  const deadline = Date.now() + timeoutMs;
  let missing = 0;
  while (Date.now() < deadline) {
    const landed = await provider.fetchUTxOs(txHash).then(
      (outputs) => outputs.length > 0,
      () => false, // not indexed yet
    );
    try {
      const atEngine = await provider.fetchAddressUTxOs(engine);
      const left = spent.some((ref) =>
        atEngine.some((u) => u.input.txHash === ref.txHash && u.input.outputIndex === ref.outputIndex),
      );
      if (landed && !left && (await provider.fetchAddressUTxOs(payer)).some((u) => u.input.txHash === txHash)) return;
      if (!landed && !left) {
        missing += 1;
        if (missing >= 5) throw new ShardSpent(txHash);
      } else {
        missing = 0;
      }
    } catch (err) {
      if (err instanceof ShardSpent) throw err;
      // not answered: ask again
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/**
 * Wait until the chain (its latest block) reaches `time` (POSIX ms), so a
 * validity range starting there is accepted.
 */
export async function waitUntil(provider: ChainProvider, time: number, timeoutMs = 600_000): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await chainTime(provider)) >= time) return;
    } catch (err) {
      // A read that failed is asked again, until time runs out.
      if (Date.now() > deadline) throw err;
    }
    if (Date.now() > deadline) throw new Error("the chain did not advance in time");
    await wait(2000);
  }
}

/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op on a public network (use a pre-funded
 * wallet there). Requires YACI_ADMIN_URL to have been published to ../.env by
 * the devnet's `just dev`.
 *
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(provider: ChainProvider, address: string, ada: string): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
