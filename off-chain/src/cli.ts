import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { type BuiltTx, TxBuilder } from "@meshsdk/core";

import {
  parseAmount,
  parseAsset,
  parseCredential,
  parseDuration,
  parseIndex,
  parseRecipient,
  parseReward,
  parseWhen,
} from "./cli-args.js";
import { buildDemoToken } from "./demo-token.js";
import type { ShardUtxo } from "./engine/builders.js";
import {
  addressFromBech32,
  addressToBech32,
  type Credential,
  type EngineParams,
  paymentCredentialOf,
  protocolSettingsToData,
  toCbor,
} from "./engine/data.js";
import type { CampaignEngine } from "./engine/engine.js";
import {
  allocate,
  allocationsFromJson,
  allocationsToJson,
  buildEpoch,
  type Epoch,
  epochFromJson,
  epochToJson,
  snapshotsFromJson,
  verifyEpoch,
} from "./engine/rewards.js";
import { hasBundledBlueprint } from "./engine/script.js";
import {
  appendSnapshot,
  assetText,
  fetchHoldersFrom,
  snapshotFileToJson,
  splitRewardable,
} from "./engine/snapshots.js";
import {
  type ChainProvider,
  createEngineFromEnv,
  createProvider,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  describeProvider,
  type EngineEnv,
  ENGINE_FILE,
  holderSources,
  loadDeployment,
  loadEngineDeployment,
  loadEnv,
  networkName,
  resolveNetwork,
  saveDeployment,
  saveEngineDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { formatCampaignSummary, summarizeCampaign } from "./report.js";
import { chainTime, launchSettings } from "./settings.js";

// Runnable entry point for `just dev` / `npm start` and every engine command.
// It submits real transactions when the blueprint is bundled and the required
// environment variables are present, and degrades to guidance otherwise. The
// blueprint is bundled from ../blueprint/plutus.json before this runs (the npm
// "pre" hooks call scripts/bundle-blueprint.mjs). Every command is listed in
// USAGE below; the Justfile has a recipe for each.

const USAGE = `Usage: npx tsx src/cli.ts <command> [arguments] [options]

Settings (the protocol's parameters):
  status                                   blueprint, connection, Settings, campaigns
  settings-init [--fee-bps N] [--fee-address ADDR] [--guardian CRED]
                [--min-window DUR] [--apply-delay DUR] [--force]
  settings-set  [--fee-bps N] [--fee-address ADDR] [--guardian CRED]
                [--min-window DUR] [--paused true|false]
  pause | unpause

Engine:
  deploy-ref [--address ADDR]              publish the engine script as a reference script
  campaign-create --budget N [--reward lovelace|POLICY.NAME] [--window DUR]
                [--vest DUR] [--grace DUR] [--deadline WHEN] [--operator CRED] [--owner ADDR]
  top-up <campaign> <amount>
  allocate <snapshots.json> [--budget N] [--out FILE]
  epoch-post <campaign> <allocations.json> [--ttl DUR] [--max-leaves N]
  claim <epoch-file> [--for ADDR|CRED] [--batch N]
  veto <campaign> <epoch> [--shard I] [--as owner|guardian]
  reclaim <campaign> [--epoch N]
  close <campaign> [--to ADDR]
  verify-epoch <epoch-file> [--veto] [--as owner|guardian]
  report [campaign]

Snapshots and the demo token:
  snapshot --asset POLICY.NAME [--out FILE] [--exclude CRED]... [--allow-empty]
                                           append the asset's holders now to a snapshots
                                           file (default snapshots.json), for allocate
  demo-token --name NAME --to ADDR=QTY [--to ADDR=QTY]...
                                           mint a token only this wallet can mint, and pay it out

  The period of a snapshots file runs from its first snapshot to its latest: each
  snapshot's balances count until the next one, and the latest closes the period.
  Take one when the epoch starts, on a schedule while it runs, and one when it
  ends; then start a new file (--out) for the next epoch. --exclude adds a
  credential (a pool script, say) that allocate skips; it is kept in the file.

  DUR is ms, or a number with ms|s|m|h|d (e.g. 90s, 1h, 30d).
  WHEN is POSIX ms, an ISO date, or +DUR from now.
  CRED is an address (its payment credential), key:HASH, script:HASH, or a key hash.
  POLICY.NAME is a policy id and an asset name, both in hex.`;

/** Where epoch files are written and read. */
const EPOCHS_DIR = "epochs";

const iso = (ms: number) => new Date(ms).toISOString();
const credentialText = (c: Credential) => `${c.kind}:${c.hash}`;

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

/**
 * The configuration, or an error naming what is missing. Engine commands need
 * the bundled blueprint and a wallet; a command that does not use the engine
 * passes `blueprint: false`, and one that only reads the chain `wallet: false`.
 */
function requireEnv(options: { wallet?: boolean; blueprint?: boolean } = {}): EngineEnv {
  if (options.blueprint !== false && !hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
  }
  const env = loadEnv(undefined, { wallet: options.wallet !== false });
  if (!env.ok) {
    throw new Error(`Missing required configuration: ${env.missing.join(", ")}. See .env.example.`);
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: npx tsx src/cli.ts settings-init`,
    );
  }
  const wired = await createEngineFromEnv({ env, deployment, engine: loadEngineDeployment() });
  return { ...wired, env, address: await wired.wallet.getChangeAddress() };
}

/**
 * Sign with the wallet, submit, and wait until each address lists the
 * transaction's outputs, so the next build reads fresh UTxOs. Returns the hash.
 */
async function submit(built: BuiltTx, provider: ChainProvider, ...addresses: string[]): Promise<string> {
  await built.sign();
  await built.submit();
  for (const address of addresses) await waitForTx(provider, built.txHash, address);
  return built.txHash;
}

function epochPath(campaign: string, epoch: number): string {
  return join(EPOCHS_DIR, campaign, `epoch-${epoch}.json`);
}

function readEpochFile(path: string): Epoch {
  return epochFromJson(readFileSync(path, "utf-8"));
}

/** The epoch files written for a campaign, by epoch number. */
function localEpochs(campaign: string): Epoch[] {
  const dir = join(EPOCHS_DIR, campaign);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^epoch-\d+\.json$/.test(f))
    .map((f) => readEpochFile(join(dir, f)))
    .sort((a, b) => a.epoch - b.epoch);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component first:  just -f ../on-chain/Justfile build");
    return;
  }
  console.log("Bundled on-chain blueprint: the campaign engine validator is available.");
  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  console.log(`Network: ${env.env.network}, via ${describeProvider(env.env.provider)}`);
  if (loadDeployment() === null) {
    console.log("No Settings instance yet; launch one with:  npx tsx src/cli.ts settings-init");
    return;
  }
  const { engine, settings } = await connect();
  const networkId = env.env.networkId;
  try {
    const state = await settings.read();
    printParams("Settings", state.params, networkId);
    if (state.pending) {
      printParams(`Pending (apply after ${iso(state.pending.applyAfter)})`, state.pending.params, networkId);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
  console.log(`Engine: ${engine.engine.address}`);
  console.log(`  policy id: ${engine.engine.hash}`);
  const ref = loadEngineDeployment().referenceScript;
  console.log(`  reference script: ${ref ? `${ref.txHash}#${ref.outputIndex}` : "none (run deploy-ref)"}`);
  const campaigns = await engine.campaigns();
  console.log(`Open campaigns: ${campaigns.length}`);
  for (const c of campaigns) console.log(`  ${c.datum.id}  budget ${c.datum.budget}  next epoch ${c.datum.nextEpoch}`);
}

function printParams(title: string, p: EngineParams, networkId: number): void {
  console.log(`${title}:`);
  console.log(`  paused:      ${p.paused}`);
  console.log(`  fee:         ${p.feeBps} bps to ${addressToBech32(p.feeAddress, networkId)}`);
  console.log(`  guardian:    ${credentialText(p.guardian)}`);
  console.log(`  min window:  ${p.minWindow} ms`);
}

/** Settings parameters from command-line options, over `base`. */
function paramsFrom(
  values: Record<string, string | boolean | undefined>,
  base: EngineParams,
): EngineParams {
  const paused = values.paused;
  if (paused !== undefined && paused !== "true" && paused !== "false") {
    throw new Error("--paused takes true or false");
  }
  return {
    paused: paused === undefined ? base.paused : paused === "true",
    feeBps: values["fee-bps"] === undefined ? base.feeBps : parseIndex(values["fee-bps"] as string, "--fee-bps"),
    feeAddress:
      values["fee-address"] === undefined ? base.feeAddress : addressFromBech32(values["fee-address"] as string),
    guardian: values.guardian === undefined ? base.guardian : parseCredential(values.guardian as string),
    minWindow:
      values["min-window"] === undefined ? base.minWindow : parseDuration(values["min-window"] as string),
  };
}

const SETTINGS_OPTIONS = {
  "fee-bps": { type: "string" },
  "fee-address": { type: "string" },
  guardian: { type: "string" },
  "min-window": { type: "string" },
  paused: { type: "string" },
} as const;

async function settingsInit(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { ...SETTINGS_OPTIONS, "apply-delay": { type: "string" }, force: { type: "boolean" } },
  });
  if (loadDeployment() !== null && !values.force) {
    throw new Error(
      `${DEPLOYMENT_FILE} already names a Settings instance; campaigns are bound to it. ` +
        "Pass --force to launch a new one (for example on a reset devnet).",
    );
  }
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op on a public network.
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }
  // Defaults: no fee (paid to this wallet if one is set), this wallet's key as
  // guardian, a one-minute minimum window.
  const params = paramsFrom(values, {
    paused: false,
    feeBps: 0,
    feeAddress: addressFromBech32(address),
    guardian: paymentCredentialOf(address),
    minWindow: 60_000,
  });
  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    params,
    applyDelay: values["apply-delay"] === undefined ? 0 : parseDuration(values["apply-delay"]),
  });
  const txHash = await submit(built, provider, address);
  saveDeployment(deployment);
  console.log("Settings launched.");
  console.log(`  tx: ${txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}; the engine is bound to it.`);
}

/** Same parameters? Compared as the Plutus data the Settings datum holds. */
function sameParams(a: EngineParams, b: EngineParams): boolean {
  return toCbor(protocolSettingsToData(a)) === toCbor(protocolSettingsToData(b));
}

/** Propose `params`, wait out the apply delay, and apply them. */
async function changeSettings(update: (current: EngineParams) => EngineParams): Promise<void> {
  const { settings, provider, address } = await connect();
  const state = await settings.read();
  const target = update(state.params);
  if (sameParams(target, state.params) && state.pending === null) {
    console.log("Settings already hold these parameters; nothing to do.");
    return;
  }
  let applyAfter: number;
  if (state.pending !== null && sameParams(state.pending.params, target)) {
    applyAfter = state.pending.applyAfter;
    console.log("These parameters are already proposed; applying them.");
  } else {
    const proposal = await settings.propose(target);
    console.log("Proposed new parameters.");
    console.log(`  tx: ${await submit(proposal.built, provider, address)}`);
    applyAfter = proposal.applyAfter;
  }
  console.log(`Waiting until ${iso(applyAfter)} to apply them…`);
  await waitUntil(provider, applyAfter);
  console.log(`Applied.\n  tx: ${await submit(await settings.apply(), provider, address)}`);
}

async function settingsSet(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: SETTINGS_OPTIONS });
  await changeSettings((current) => paramsFrom(values, current));
}

async function deployRef(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { address: { type: "string" } } });
  const { engine, settings, provider, address } = await connect();
  const { built, outRef } = await engine.deployReferenceScript(
    values.address === undefined ? {} : { address: values.address },
  );
  const txHash = await submit(built, provider, address);
  saveEngineDeployment({ referenceScript: outRef, settingsPolicy: settings.ref.policyId });
  console.log("Engine script published as a reference script.");
  console.log(`  output: ${txHash}#${outRef.outputIndex}`);
  console.log(`  saved to ${ENGINE_FILE}; later transactions use it.`);
}

async function campaignCreate(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      budget: { type: "string" },
      reward: { type: "string", default: "lovelace" },
      window: { type: "string", default: "1h" },
      vest: { type: "string", default: "30d" },
      grace: { type: "string", default: "30d" },
      deadline: { type: "string", default: "+90d" },
      operator: { type: "string" },
      owner: { type: "string" },
    },
  });
  const { engine, provider, address } = await connect();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }
  const now = await engine.now();
  const { built, campaignId } = await engine.createCampaign({
    owner: values.owner ?? address,
    operator: values.operator === undefined ? paymentCredentialOf(address) : parseCredential(values.operator),
    reward: parseReward(values.reward),
    budget: parseAmount(values.budget, "--budget"),
    window: parseDuration(values.window),
    vestDuration: parseDuration(values.vest),
    recoveryGrace: parseDuration(values.grace),
    claimDeadline: parseWhen(values.deadline, now),
    now,
  });
  const txHash = await submit(built, provider, address);
  console.log(`Campaign created: ${campaignId}`);
  console.log(`  tx: ${txHash}`);
}

async function topUpCommand(args: string[]): Promise<void> {
  const [id, amount] = args;
  if (id === undefined) throw new Error("usage: top-up <campaign> <amount>");
  const { engine, provider, address } = await connect();
  const built = await engine.topUp(id, parseAmount(amount, "amount"));
  console.log(`Topped up.\n  tx: ${await submit(built, provider, address)}`);
}

function allocateCommand(args: string[]): void {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { budget: { type: "string" }, out: { type: "string", default: "allocations.json" } },
  });
  const [file] = positionals;
  if (file === undefined) throw new Error("usage: allocate <snapshots.json> [--budget N] [--out FILE]");
  const input = snapshotsFromJson(readFileSync(file, "utf-8"));
  const budget = values.budget === undefined ? input.budget : parseAmount(values.budget, "--budget");
  if (budget === undefined) throw new Error("Give the epoch budget: --budget N, or `budget` in the file");
  const result = allocate({ budget, start: input.start, end: input.end, snapshots: input.snapshots, exclude: input.exclude });
  writeFileSync(values.out, `${allocationsToJson({ ...result, period: { start: input.start, end: input.end } })}\n`);
  console.log(`Allocated ${budget} over ${result.allocations.length} beneficiaries.`);
  console.log(`  qualifying balance-days: ${result.balanceDays}`);
  console.log(`  written to ${values.out}`);
}

async function epochPost(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ttl: { type: "string" }, "max-leaves": { type: "string" } },
  });
  const [id, file] = positionals;
  if (id === undefined || file === undefined) {
    throw new Error("usage: epoch-post <campaign> <allocations.json> [--ttl DUR] [--max-leaves N]");
  }
  const { engine, provider, address } = await connect();
  const campaign = await engine.requireCampaign(id);
  const read = allocationsFromJson(readFileSync(file, "utf-8"));
  const epoch = buildEpoch({
    campaign: id,
    epoch: campaign.datum.nextEpoch,
    allocations: read.allocations,
    ...(read.period && { period: read.period }),
    ...(read.balanceDays !== undefined && { balanceDays: read.balanceDays }),
    ...(values["max-leaves"] !== undefined && { maxLeaves: parseIndex(values["max-leaves"], "--max-leaves") }),
  });
  const check = verifyEpoch(epoch);
  if (!check.ok) throw new Error(`The epoch does not check out:\n  ${check.problems.join("\n  ")}`);

  // Write the epoch file first: once the roots are on chain, claimants need it.
  const path = epochPath(id, epoch.epoch);
  mkdirSync(join(EPOCHS_DIR, id), { recursive: true });
  writeFileSync(path, `${epochToJson(epoch)}\n`);
  const { built, claimableAt } = await engine.postEpoch(id, epoch, {
    ...(values.ttl !== undefined && { ttlMs: parseDuration(values.ttl) }),
  });
  const txHash = await submit(built, provider, address);
  console.log(`Epoch ${epoch.epoch} posted: ${epoch.shards.length} shard(s), ${epoch.total} in total.`);
  console.log(`  tx: ${txHash}`);
  console.log(`  claims open at ${iso(claimableAt)}; until then it can be vetoed.`);
  console.log(`  epoch file: ${path} (publish it)`);
}

async function claimCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { for: { type: "string" }, batch: { type: "string", default: "16" } },
  });
  const [file] = positionals;
  if (file === undefined) throw new Error("usage: claim <epoch-file> [--for ADDR|CRED] [--batch N]");
  const batch = parseIndex(values.batch, "--batch");
  if (batch < 1) throw new Error("--batch must be at least 1");
  const epoch = readEpochFile(file);
  const beneficiary = values.for === undefined ? undefined : parseCredential(values.for);
  const { engine, provider, address } = await connect();

  // One batch per transaction; the chain is read again before each, as every
  // claim spends its shard's UTxO.
  let paid = 0;
  for (;;) {
    const [next] = await engine.claimable(epoch, beneficiary);
    if (next === undefined) break;
    const items = next.items.slice(0, batch);
    const built = await engine.claim([{ shard: next.shard, items }]);
    const txHash = await submit(built, provider, address, engine.engine.address);
    paid += items.length;
    console.log(`Claimed ${items.length} leaf(s) of shard ${next.shard.datum.shard} into vesting.\n  tx: ${txHash}`);
  }
  console.log(paid === 0 ? "Nothing to claim right now." : `Done: ${paid} leaf(s) claimed.`);
}

/** Veto `shards` one by one (each veto spends one shard). */
async function vetoShards(
  engine: CampaignEngine,
  provider: ChainProvider,
  address: string,
  shards: ShardUtxo[],
  by: "owner" | "guardian",
): Promise<void> {
  for (const shard of shards) {
    const txHash = await submit(await engine.veto(shard, { by }), provider, address);
    console.log(`Vetoed shard ${shard.datum.shard} of epoch ${shard.datum.epoch}; refunded ${shard.datum.remaining}.`);
    console.log(`  tx: ${txHash}`);
  }
}

function parseBy(value: string | undefined): "owner" | "guardian" {
  if (value === undefined || value === "owner" || value === "guardian") return value ?? "owner";
  throw new Error("--as takes owner or guardian");
}

async function vetoCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { shard: { type: "string" }, as: { type: "string" } },
  });
  const [id, epochText] = positionals;
  if (id === undefined || epochText === undefined) {
    throw new Error("usage: veto <campaign> <epoch> [--shard I] [--as owner|guardian]");
  }
  const { engine, provider, address } = await connect();
  const now = await engine.now();
  const shards = (await engine.shards(id, parseIndex(epochText, "epoch")))
    .filter((s) => values.shard === undefined || s.datum.shard === parseIndex(values.shard, "--shard"))
    .filter((s) => now < s.datum.claimableAt);
  if (shards.length === 0) throw new Error("No pending shard to veto (its window may have closed)");
  await vetoShards(engine, provider, address, shards, parseBy(values.as));
}

async function reclaimCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { epoch: { type: "string" } },
  });
  const [id] = positionals;
  if (id === undefined) throw new Error("usage: reclaim <campaign> [--epoch N]");
  const { engine, provider, address } = await connect();
  const now = await engine.now();
  const epoch = values.epoch === undefined ? undefined : parseIndex(values.epoch, "--epoch");
  const expired = (await engine.shards(id, epoch)).filter((s) => now >= s.datum.claimDeadline);
  if (expired.length === 0) {
    console.log("No shard is past its claim deadline.");
    return;
  }
  for (const shard of expired) {
    const txHash = await submit(await engine.reclaim(shard), provider, address);
    console.log(`Reclaimed shard ${shard.datum.shard} of epoch ${shard.datum.epoch}: ${shard.datum.remaining} back to the funder.`);
    console.log(`  tx: ${txHash}`);
  }
}

async function closeCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { to: { type: "string" } },
  });
  const [id] = positionals;
  if (id === undefined) throw new Error("usage: close <campaign> [--to ADDR]");
  const { engine, provider, address } = await connect();
  const campaign = await engine.requireCampaign(id);
  const built = await engine.close(id, values.to === undefined ? {} : { to: values.to });
  console.log(`Closed campaign ${id}; ${campaign.datum.budget} withdrawn.`);
  console.log(`  tx: ${await submit(built, provider, address)}`);
}

/**
 * The watcher: recompute every root of a published epoch file, compare the
 * shards with those on chain, and (with --veto) veto any mismatch still inside
 * its window. Exits non-zero when anything is wrong, for use from a scheduler.
 */
async function verifyEpochCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { veto: { type: "boolean" }, as: { type: "string" } },
  });
  const [file] = positionals;
  if (file === undefined) throw new Error("usage: verify-epoch <epoch-file> [--veto] [--as owner|guardian]");
  const epoch = readEpochFile(file);
  const check = verifyEpoch(epoch);
  for (const problem of check.problems) console.log(`  file: ${problem}`);

  const { engine, provider, address } = await connect();
  const now = await engine.now();
  const onChain = await engine.shards(epoch.campaign, epoch.epoch);
  const bad: ShardUtxo[] = [];
  for (const shard of onChain) {
    const d = shard.datum;
    const published = epoch.shards[d.shard];
    const recomputed = check.shards[d.shard];
    const reasons = [
      published === undefined && "is not in the file",
      recomputed !== undefined && !recomputed.ok && "fails the file checks",
      recomputed?.root !== undefined && recomputed.root !== d.root && "has a root the leaves do not give",
      recomputed !== undefined && recomputed.total !== d.total && "commits another total",
      published !== undefined && published.leaves.length !== d.leaves && "has another leaf count",
    ].filter((r): r is string => typeof r === "string");
    const status = now < d.claimableAt ? `pending until ${iso(d.claimableAt)}` : "open for claims";
    if (reasons.length === 0) {
      console.log(`Shard ${d.shard}: OK (${status}).`);
    } else {
      console.log(`Shard ${d.shard}: MISMATCH, it ${reasons.join(", ")} (${status}).`);
      bad.push(shard);
    }
  }
  if (onChain.length === 0) console.log("No live shard of this epoch on chain (claimed out, vetoed or reclaimed).");

  if (bad.length > 0 && values.veto) {
    const pending = bad.filter((s) => now < s.datum.claimableAt);
    if (pending.length < bad.length) console.log(`${bad.length - pending.length} mismatching shard(s) are past their window.`);
    await vetoShards(engine, provider, address, pending, parseBy(values.as));
  }
  if (!check.ok || bad.length > 0) process.exitCode = 1;
  else console.log("Every root matches the published leaves.");
}

/** Per campaign: budget, allocated, claimed, remaining, and spend per balance-day. */
async function report(args: string[]): Promise<void> {
  const [only] = args;
  const { engine } = await connect();
  const open = await engine.campaigns();
  const local = existsSync(EPOCHS_DIR) ? readdirSync(EPOCHS_DIR).filter((d) => /^[0-9a-f]{56}$/.test(d)) : [];
  const ids = only !== undefined ? [only] : [...new Set([...open.map((c) => c.datum.id), ...local])];
  if (ids.length === 0) console.log("No campaigns yet.");

  // Tracked amounts only (datums and epoch files): an ada-reward output also
  // holds its min-ada as a deposit, which is no part of any budget.
  for (const id of ids) {
    const campaign = open.find((c) => c.datum.id === id) ?? (await engine.campaign(id));
    const summary = summarizeCampaign(id, campaign, await engine.shards(id), localEpochs(id));
    for (const line of formatCampaignSummary(summary)) console.log(line);
  }
}

/**
 * Read every holder of an asset now and append the snapshot to a snapshots
 * file. Needs a provider, not a wallet.
 */
async function snapshotCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      asset: { type: "string" },
      out: { type: "string", default: "snapshots.json" },
      exclude: { type: "string", multiple: true },
      "allow-empty": { type: "boolean" },
    },
  });
  if (values.asset === undefined) {
    throw new Error("usage: snapshot --asset POLICY.NAME [--out FILE] [--exclude CRED]... [--allow-empty]");
  }
  const asset = parseAsset(values.asset);
  const exclude = (values.exclude ?? []).map(parseCredential);
  // Read the file first: a malformed one fails before anything is fetched.
  const existing = existsSync(values.out) ? snapshotsFromJson(readFileSync(values.out, "utf-8")) : null;

  const env = requireEnv({ wallet: false, blueprint: false });
  const provider = createProvider(env.provider);
  const time = await chainTime(provider);
  const { holders, source } = await fetchHoldersFrom(provider, asset, holderSources(env.provider));
  const { rewardable, skipped } = splitRewardable(holders);
  if (rewardable.length === 0 && !values["allow-empty"]) {
    throw new Error(
      `No address holds ${assetText(asset)}: check the policy id and the hex name. ` +
        "Pass --allow-empty to record an empty snapshot all the same.",
    );
  }

  const file = appendSnapshot(existing, {
    time,
    asset: assetText(asset),
    network: networkName(env),
    holders: rewardable,
    exclude,
  });
  // Write beside the file and rename over it: a run cut short never leaves
  // the record of earlier snapshots half written.
  writeFileSync(`${values.out}.tmp`, `${snapshotFileToJson(file)}\n`);
  renameSync(`${values.out}.tmp`, values.out);
  const held = rewardable.reduce((acc, h) => acc + h.quantity, 0n);
  console.log(`Snapshot at ${iso(time)}: ${rewardable.length} holder(s), ${held} in all (from ${source}).`);
  if (skipped.length > 0) {
    console.log(`  skipped ${skipped.length} Byron address(es): they cannot receive rewards.`);
  }
  console.log(`  ${values.out}: ${file.snapshots.length} snapshot(s), period ${iso(file.start)} to ${iso(file.end)}.`);
  if (file.exclude.length > 0) {
    console.log(`  excluded from rewards: ${file.exclude.map(credentialText).join(", ")}`);
  }
}

/**
 * Mint a demo token under a policy only this wallet can sign for, paying each
 * recipient in the same transaction.
 */
async function demoTokenCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { name: { type: "string" }, to: { type: "string", multiple: true } },
  });
  if (values.name === undefined || values.to === undefined || values.to.length === 0) {
    throw new Error("usage: demo-token --name NAME --to ADDR=QTY [--to ADDR=QTY]...");
  }
  const recipients = values.to.map(parseRecipient);
  const env = requireEnv({ blueprint: false });
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }
  const key = paymentCredentialOf(address);
  if (key.kind !== "key") throw new Error("The wallet's address has no payment key to sign the policy with");

  const builder = new TxBuilder({ network: await resolveNetwork(env, provider), provider });
  const { built, policyId, assetName, minted } = await buildDemoToken({
    builder,
    payer: wallet,
    keyHash: key.hash,
    name: values.name,
    recipients,
  });
  const txHash = await submit(built, provider, address);
  console.log(`Minted ${minted} ${values.name} under a policy only this wallet can sign for.`);
  console.log(`  tx: ${txHash}`);
  console.log(`  policy id: ${policyId}`);
  console.log(`  asset:     ${assetText({ policyId, assetName })}   (for snapshot --asset)`);
  for (const r of recipients) console.log(`  ${r.quantity} to ${r.address}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      return printStatus();
    case "settings-init":
      return settingsInit(args);
    case "settings-set":
      return settingsSet(args);
    case "pause":
      return changeSettings((p) => ({ ...p, paused: true }));
    case "unpause":
      return changeSettings((p) => ({ ...p, paused: false }));
    case "deploy-ref":
      return deployRef(args);
    case "campaign-create":
      return campaignCreate(args);
    case "top-up":
      return topUpCommand(args);
    case "allocate":
      return allocateCommand(args);
    case "epoch-post":
      return epochPost(args);
    case "claim":
      return claimCommand(args);
    case "veto":
      return vetoCommand(args);
    case "reclaim":
      return reclaimCommand(args);
    case "close":
      return closeCommand(args);
    case "verify-epoch":
      return verifyEpochCommand(args);
    case "report":
      return report(args);
    case "snapshot":
      return snapshotCommand(args);
    case "demo-token":
      return demoTokenCommand(args);
    case "help":
    case "--help":
      console.log(USAGE);
      return;
    default:
      throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
