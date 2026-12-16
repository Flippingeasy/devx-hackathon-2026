import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import { type BuiltTx, toMeshUtxo, TxBuilder } from "@meshsdk/core";
import { claimParts, vestingScriptAddress } from "@contracts-library/meshjs";

import {
  parseAmount,
  parseAsset,
  parseCredential,
  parseDuration,
  parseIndex,
  parseMinNet,
  parseRecipient,
  parseReward,
  parseWhen,
  termsFromOptions,
} from "./cli-args.js";
import { buildDemoToken } from "./demo-token.js";
import { auditEpoch, checkSchedule, snapshotsMatchTerms } from "./engine/audit.js";
import { formatAda, gainPerExtraLeaf, pickLeaves } from "./engine/bounty.js";
import type { ShardUtxo } from "./engine/builders.js";
import {
  addressFromBech32,
  addressToBech32,
  type Credential,
  type EngineParams,
  paymentCredentialOf,
  protocolSettingsToData,
  sameCredential,
  toCbor,
} from "./engine/data.js";
import type { CampaignEngine } from "./engine/engine.js";
import {
  allocate,
  allocationsFromJson,
  allocationsToJson,
  buildEpoch,
  checkAgainstCampaign,
  type Epoch,
  epochFromJson,
  epochToJson,
  extraShards,
  type SnapshotFile,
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
  epochLengthOf,
  minLeafOf,
  minRewardOf,
  type Terms,
  termsFromJson,
  termsHash,
  termsToJson,
} from "./engine/terms.js";
import { readVestingPosition, type VestingPosition } from "./engine/vesting.js";
import {
  DEFAULT_BATCH,
  describeEarnings,
  describeRound,
  epochFiles,
  keeperRound,
  pauseAfter,
  roundEarnings,
  roundFailed,
} from "./keeper.js";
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
  waitForClaim,
  waitForTx,
  waitUntil,
} from "./node.js";
import { formatImpact, measureImpact, mergeSnapshots, rewardsOf } from "./impact.js";
import { describeTerms, formatCampaignSummary, summarizeCampaign } from "./report.js";
import { EpochSources, withoutCopies, writeEpochIndex } from "./sources.js";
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
                [--vest DUR] [--grace DUR] [--deadline WHEN] [--operator CRED] [--owner ADDR] [--ttl DUR]
                (--terms FILE | --asset POLICY.NAME [--name TEXT] [--exclude CRED]...
                                           [--epoch DUR] [--snapshots DUR] [--min-reward N])
                [--bounty LOVELACE|auto --bounty-budget LOVELACE [--bounty-batch N] [--allow-low-bounty]]
  top-up <campaign> <amount> [--bounty LOVELACE]
                                           add to the budget (0 for none), to the bounties, or to both
  allocate <snapshots.json> [--budget N] [--out FILE] [--terms FILE]
  epoch-post <campaign> <allocations.json> [--ttl DUR] [--max-leaves N]
  claim <epoch-file> [--for ADDR|CRED] [--batch N]
  keeper [epoch-file|folder]... [--every DUR] [--batch N] [--min-net LOVELACE|any] [--once] [--dry-run]
                [--from URL]... [--heartbeat FILE]
                                           claim for every beneficiary, in rounds over the epoch
                                           files (default: all in epochs/), pausing DUR between
                                           rounds (default 5m), or less when a window closes
                                           sooner. --once: a single round. --dry-run: a single
                                           round that claims nothing and says where each file stands.
                                           --min-net: skip and report a claim that would net less
                                           (bounty, less fee and ada put into vesting outputs)
                                           --from: also read epoch files published on the web: one
                                           file, or an index.json as epoch-post writes it.
                                           --heartbeat: a file to touch after every round.
  veto <campaign> <epoch> [--shard I] [--as owner|guardian]
                                           every pending shard of the epoch, in one transaction
  reclaim <campaign> [--epoch N]           every expired shard, up to 16 per transaction
  close <campaign>                         everything the campaign holds goes back to its funder
  verify-epoch <epoch-file> [--snapshots FILE [--terms FILE]] [--veto] [--as owner|guardian]
  report [campaign]
  campaign-impact <snapshots.json>... --start WHEN --end WHEN [--launch] [--epoch FILE]...
                [--reward-ada] [--bounties LOVELACE] [--compare FILE]... [--after DAYS]...
                                           how deposits moved before, during and after a campaign,
                                           what the extra ones cost and how much stayed
  withdraw [--all]                         your vesting rewards: list them, withdraw what has
                                           vested from the first (--all: from every one)

  A campaign commits to its terms: which asset's holders qualify, who never does,
  and that rewards are pro-rata to balance × time. campaign-create writes them to
  terms/<hash>.json (publish it) and puts the hash on chain; --terms FILE takes an
  existing terms file, else --asset and the options after it build one.
  verify-epoch --snapshots recomputes the epoch from those snapshots under those
  terms (default terms/<hash>.json) and compares every leaf.
  --min-reward N makes them terms of version 2: a holder whose share of an epoch is
  below N (the reward's smallest unit) gets nothing, and the rest share the budget.
  The campaign records the same N on chain, where smaller leaves earn no bounty.
  --ttl is how long the transaction stays valid (default 10m; a devnet needs 30s).
  --deadline must leave more than two windows: one to challenge an epoch, one to claim it.
  verify-epoch also checks the campaign's minimum, the shards an epoch was cut into, and
  that epochs are not posted faster than the terms' --epoch.

  A bounty pays whoever submits the claims. A claim earns it by paying --bounty-batch
  leaves of one shard (default 16) worth --min-reward or more, or the shard's last ones,
  if one of them is worth that much. It is fixed for good;
  --bounty-budget is what is set aside for it, and top-up --bounty adds more. The batch
  is priced when the campaign is created: one that fits in no transaction is refused, and
  so is a bounty that nets an operator less than 5 ada, unless --allow-low-bounty is
  given. --bounty auto takes the lowest that does. Set --min-reward with a bounty: without
  one, spreading a position over many wallets earns a share of a bounty for each.

  The keeper goes for bounties first, full batches before others, in a random order, and
  carries on when another operator is faster. By default it skips a claim that would lose
  money when the campaign pays a bounty, and pays every recipient of one that does not.
  --batch is the most leaves in one transaction (default 16, or the bounty's batch).

Snapshots and the demo token:
  snapshot (--asset POLICY.NAME [--exclude CRED]... | --terms FILE) [--out FILE] [--allow-empty]
                                           append the asset's holders now to a snapshots
                                           file (default snapshots.json), for allocate
  demo-token --name NAME --to ADDR=QTY [--to ADDR=QTY]...
                                           mint a token only this wallet can mint, and pay it out

  The period of a snapshots file runs from its first snapshot to its latest: each
  snapshot's balances count until the next one, and the latest closes the period.
  Take one when the epoch starts, on a schedule while it runs, and one when it
  ends; then start a new file (--out) for the next epoch. --exclude adds a
  credential (a pool script, say) that allocate skips; it is kept in the file.
  --terms takes the asset and the exclusions from a campaign's terms.

  DUR is ms, or a number with ms|s|m|h|d (e.g. 90s, 1h, 30d).
  WHEN is POSIX ms, an ISO date, or +DUR from now.
  CRED is an address (its payment credential), key:HASH, script:HASH, or a key hash.
  POLICY.NAME is a policy id and an asset name, both in hex.`;

/** Where epoch files are written and read. */
const EPOCHS_DIR = "epochs";

/** Where campaign terms are written and looked up: terms/<hash>.json. */
const TERMS_DIR = "terms";

const iso = (ms: number) => new Date(ms).toISOString();
const credentialText = (c: Credential) => `${c.kind}:${c.hash}`;

// ---------------------------------------------------------------------------
// Terms files
// ---------------------------------------------------------------------------

/**
 * A terms file's text, refusing bytes that are not UTF-8: the hash is over the
 * bytes, and text read back from other bytes would hash differently.
 */
function readTermsText(path: string): string {
  const bytes = readFileSync(path);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error(`${path} is not UTF-8 text`);
  return text;
}

/** Read the terms file at `path`: its exact text, its terms and its hash. */
function readTermsFile(path: string): { text: string; terms: Terms; hash: string } {
  const text = readTermsText(path);
  return { text, terms: termsFromJson(text), hash: termsHash(text) };
}

/** Write the canonical text of `terms` to terms/<hash>.json. */
function publishTerms(terms: Terms): { text: string; hash: string; path: string } {
  const text = termsToJson(terms);
  const hash = termsHash(text);
  const path = join(TERMS_DIR, `${hash}.json`);
  mkdirSync(TERMS_DIR, { recursive: true });
  writeFileSync(path, text);
  return { text, hash, path };
}

/** terms/<hash>.json, when it is here and hashes to `hash`. */
function localTerms(hash: string): { text: string; terms: Terms; hash: string } | undefined {
  const path = join(TERMS_DIR, `${hash}.json`);
  if (!existsSync(path)) return undefined;
  try {
    const read = readTermsFile(path);
    return read.hash === hash ? read : undefined;
  } catch {
    return undefined;
  }
}

/** Refuse a snapshots file whose asset or exclusions are not the terms'. */
function requireSnapshotsMatch(file: SnapshotFile, terms: Terms, path: string): void {
  const problems = snapshotsMatchTerms(file, terms);
  if (problems.length > 0) {
    throw new Error(`${path} does not fit the terms:\n  ${problems.join("\n  ")}`);
  }
}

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
  const used = engine.context().referenceScript !== undefined;
  console.log(
    `  reference script: ${
      ref === undefined
        ? "none (run deploy-ref)"
        : `${ref.txHash}#${ref.outputIndex}${used ? "" : " holds another engine; run deploy-ref"}`
    }`,
  );
  const campaigns = await engine.campaigns();
  console.log(`Open campaigns: ${campaigns.length}`);
  for (const c of campaigns) {
    console.log(`  ${c.datum.id}  budget ${c.datum.budget}  next epoch ${c.datum.nextEpoch}`);
    const terms = localTerms(c.datum.terms);
    console.log(
      `    terms ${c.datum.terms}${terms ? `: ${describeTerms(terms.terms)}` : ` (no ${TERMS_DIR}/<hash>.json here)`}`,
    );
  }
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
  saveEngineDeployment({
    referenceScript: outRef,
    settingsPolicy: settings.ref.policyId,
    engineHash: engine.engine.hash,
  });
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
      terms: { type: "string" },
      asset: { type: "string" },
      name: { type: "string" },
      exclude: { type: "string", multiple: true },
      epoch: { type: "string" },
      snapshots: { type: "string" },
      "min-reward": { type: "string" },
      bounty: { type: "string" },
      "bounty-batch": { type: "string" },
      "bounty-budget": { type: "string" },
      "allow-low-bounty": { type: "boolean", default: false },
      ttl: { type: "string" },
    },
  });

  // The terms: a file, or built from --asset and the options after it. Either
  // way the canonical text is written to terms/<hash>.json before the campaign
  // is built, and the hash goes on chain.
  const building = values.asset !== undefined;
  if (building === (values.terms !== undefined)) {
    throw new Error(
      "Give the campaign's terms: --terms FILE, or --asset POLICY.NAME [--name TEXT] " +
        "[--exclude CRED]... [--epoch DUR] [--snapshots DUR] [--min-reward N] (one of the two)",
    );
  }
  const details = [values.name, values.exclude, values.epoch, values.snapshots, values["min-reward"]];
  if (!building && details.some((v) => v !== undefined)) {
    throw new Error(
      "--name, --exclude, --epoch, --snapshots and --min-reward go with --asset; --terms FILE holds them already",
    );
  }
  const given = building ? undefined : readTermsFile(values.terms!);
  const terms =
    given?.terms ??
    termsFromOptions({
      asset: values.asset!,
      ...(values.name !== undefined && { name: values.name }),
      ...(values.exclude !== undefined && { exclude: values.exclude }),
      ...(values.epoch !== undefined && { epoch: values.epoch }),
      ...(values.snapshots !== undefined && { snapshots: values.snapshots }),
      ...(values["min-reward"] !== undefined && { minReward: values["min-reward"] }),
    });
  const budget = parseAmount(values.budget, "--budget");
  if (values.bounty === undefined) {
    if (values["bounty-batch"] !== undefined || values["bounty-budget"] !== undefined || values["allow-low-bounty"]) {
      throw new Error("--bounty-batch, --bounty-budget and --allow-low-bounty go with --bounty LOVELACE|auto");
    }
  } else if (values["bounty-budget"] === undefined) {
    throw new Error("--bounty needs --bounty-budget LOVELACE: what to set aside for bounties now (top-up --bounty adds more)");
  }
  const bountyBatch = values["bounty-batch"] === undefined ? DEFAULT_BATCH : parseIndex(values["bounty-batch"], "--bounty-batch");
  const bountyBudget = values["bounty-budget"] === undefined ? 0n : parseAmount(values["bounty-budget"], "--bounty-budget");
  const bountyGiven =
    values.bounty === undefined || values.bounty === "auto" ? undefined : parseAmount(values.bounty, "--bounty");

  const { engine, provider, address } = await connect();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }
  const now = await engine.now();
  const owner = values.owner ?? address;
  const reward = parseReward(values.reward);
  const schedule = {
    window: parseDuration(values.window),
    vestDuration: parseDuration(values.vest),
    recoveryGrace: parseDuration(values.grace),
    claimDeadline: parseWhen(values.deadline, now),
  };
  // Price a full batch, so that --bounty auto has its figure and the output can say what it costs.
  const minReward = minRewardOf(terms);
  const quote =
    values.bounty === undefined || bountyGiven === 0n
      ? undefined
      : await engine.quoteClaim(
          { id: "00".repeat(28), owner: addressFromBech32(owner), rewardPolicy: reward.policyId, rewardName: reward.assetName, ...schedule },
          bountyBatch,
          minReward,
        );
  // A batch that fits in no transaction has no quote; the builder refuses it and says what does fit.
  const bountyAmount = bountyGiven ?? quote?.required ?? 1n;
  const published = publishTerms(terms);
  const { built, campaignId } = await engine.createCampaign({
    owner,
    operator: values.operator === undefined ? paymentCredentialOf(address) : parseCredential(values.operator),
    reward,
    terms: published.hash,
    budget,
    ...schedule,
    now,
    ...(values.ttl !== undefined && { ttlMs: parseDuration(values.ttl) }),
    minReward,
    ...(values.bounty !== undefined && {
      bounty: {
        amount: bountyAmount,
        batch: bountyBatch,
        budget: bountyBudget,
        allowLow: values["allow-low-bounty"],
      },
    }),
  });
  const txHash = await submit(built, provider, address);
  console.log(`Campaign created: ${campaignId}`);
  console.log(`  tx: ${txHash}`);
  console.log(`  terms: ${published.hash}`);
  console.log(`    ${describeTerms(terms)}`);
  console.log(`    ${published.path} (publish it: with it, anyone can check each epoch's amounts)`);
  if (given !== undefined && given.text !== published.text) {
    console.log(`    ${values.terms} was rewritten in canonical form; the hash is of ${published.path}`);
  }
  if (quote !== undefined) {
    console.log(`  bounty: ${formatAda(bountyAmount)} ada for every ${bountyBatch} leaves of a shard, or its last ones`);
    console.log(
      `    a full batch costs an operator up to ${formatAda(quote.fee)} ada in fees and ` +
        `${formatAda(quote.vestingAda)} in vesting outputs, and nets at least ` +
        `${formatAda(bountyAmount - quote.fee - quote.vestingAda)}`,
    );
    console.log(`    ${formatAda(bountyBudget)} ada set aside: ${bountyBudget / bountyAmount} bounties`);
    console.log(
      `    splitting a position can gain about ${formatAda(gainPerExtraLeaf(bountyAmount, bountyBatch, quote.fee))} ada ` +
        `for each extra leaf; ${minReward > 0n ? `each must be worth at least ${minReward}` : "WARNING: these terms set no minimum reward, so nothing limits it (--min-reward)"}`,
    );
  }
}

async function topUpCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { bounty: { type: "string" } },
  });
  const [id, amount] = positionals;
  if (id === undefined) throw new Error("usage: top-up <campaign> <amount> [--bounty LOVELACE]");
  const bountyAmount = values.bounty === undefined ? 0n : parseAmount(values.bounty, "--bounty");
  const { engine, provider, address } = await connect();
  const built = await engine.topUp(id, parseAmount(amount, "amount"), { bountyAmount });
  console.log(`Topped up.\n  tx: ${await submit(built, provider, address)}`);
}

function allocateCommand(args: string[]): void {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      budget: { type: "string" },
      out: { type: "string", default: "allocations.json" },
      terms: { type: "string" },
    },
  });
  const [file] = positionals;
  if (file === undefined) throw new Error("usage: allocate <snapshots.json> [--budget N] [--out FILE] [--terms FILE]");
  const input = snapshotsFromJson(readFileSync(file, "utf-8"));
  // Under a campaign's terms, the snapshots must be of its asset and exclude
  // exactly whom it excludes, and the terms' minimum reward applies.
  const terms = values.terms === undefined ? undefined : readTermsFile(values.terms).terms;
  if (terms !== undefined) requireSnapshotsMatch(input, terms, file);
  const minReward = terms === undefined ? 0n : minRewardOf(terms);
  const budget = values.budget === undefined ? input.budget : parseAmount(values.budget, "--budget");
  if (budget === undefined) throw new Error("Give the epoch budget: --budget N, or `budget` in the file");
  const result = allocate({
    budget,
    start: input.start,
    end: input.end,
    snapshots: input.snapshots,
    exclude: input.exclude,
    minReward,
  });
  // Written even when it is empty, so that an earlier epoch's file is not posted in its place.
  writeFileSync(values.out, `${allocationsToJson({ ...result, period: { start: input.start, end: input.end } })}\n`);
  if (result.allocations.length === 0) {
    console.log(
      `Nobody reaches the minimum reward of ${minReward}: there is nothing to post for this epoch, ` +
        "and its budget stays in the campaign.",
    );
  } else {
    console.log(`Allocated ${budget} over ${result.allocations.length} beneficiaries.`);
  }
  if (result.belowMinimum > 0) {
    console.log(`  ${result.belowMinimum} holder(s) below the minimum reward of ${minReward} get nothing`);
  }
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
  if (read.allocations.length === 0) throw new Error(`${file} allocates nothing: there is no epoch to post`);
  // The terms, when they are here, must set the minimum the campaign records.
  const terms = localTerms(campaign.datum.terms)?.terms;
  const { minLeaf } = campaign.datum;
  if (terms !== undefined && minLeafOf(terms) !== minLeaf) {
    throw new Error(
      `The campaign records a minimum leaf of ${minLeaf}, but its terms set ${minLeafOf(terms)}: ` +
        "nothing it pays can follow both. Close it and create it again",
    );
  }
  const small = read.allocations.filter((a) => a.amount < minLeaf).length;
  if (small > 0) {
    throw new Error(`${small} reward(s) in ${file} are below the campaign's minimum of ${minLeaf}: run allocate with --terms`);
  }
  const epoch = buildEpoch({
    campaign: id,
    epoch: campaign.datum.nextEpoch,
    allocations: read.allocations,
    terms: campaign.datum.terms,
    ...(read.period && { period: read.period }),
    ...(read.balanceDays !== undefined && { balanceDays: read.balanceDays }),
    ...(values["max-leaves"] !== undefined && { maxLeaves: parseIndex(values["max-leaves"], "--max-leaves") }),
  });
  const problems = [...verifyEpoch(epoch).problems, ...checkAgainstCampaign(epoch, campaign.datum).problems];
  if (problems.length > 0) throw new Error(`The epoch does not check out:\n  ${problems.join("\n  ")}`);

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
  console.log(`  ${writeEpochIndex(EPOCHS_DIR)} lists it: publish the ${EPOCHS_DIR} folder for keepers to read (--from)`);
}

async function claimCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { for: { type: "string" }, batch: { type: "string" } },
  });
  const [file] = positionals;
  if (file === undefined) throw new Error("usage: claim <epoch-file> [--for ADDR|CRED] [--batch N]");
  const given = values.batch === undefined ? undefined : parseIndex(values.batch, "--batch");
  if (given !== undefined && given < 1) throw new Error("--batch must be at least 1");
  const epoch = readEpochFile(file);
  const beneficiary = values.for === undefined ? undefined : parseCredential(values.for);
  const { engine, provider, address } = await connect();

  // One batch per transaction; the chain is read again before each, as every
  // claim spends its shard's UTxO.
  let paid = 0;
  for (;;) {
    const [next] = await engine.claimable(epoch, beneficiary);
    if (next === undefined) break;
    const { datum } = next.shard;
    // The bounty's batch when it pays one; small leaves take claims of their own here.
    const items = pickLeaves(datum, next.items, given ?? (datum.bounty > 0n ? datum.bountyBatch : DEFAULT_BATCH));
    const claims = [{ shard: next.shard, items }];
    const built = await engine.claim(claims);
    const earnings = engine.earnings(built, claims);
    const txHash = await submit(built, provider, address, engine.engine.address);
    paid += items.length;
    console.log(`Claimed ${items.length} leaf(s) of shard ${next.shard.datum.shard} into vesting.\n  tx: ${txHash}`);
    if (next.shard.datum.bounty > 0n) console.log(`  ${describeEarnings(earnings)}`);
  }
  console.log(paid === 0 ? "Nothing to claim right now." : `Done: ${paid} leaf(s) claimed.`);
}

/**
 * Claim for everyone, round after round. Each round reads the epoch files
 * again, so a new epoch needs no restart, and claims every leaf that is open.
 * It prints each claim and what it earned, and what is left whenever that
 * changes.
 */
async function keeperCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      every: { type: "string", default: "5m" },
      batch: { type: "string" },
      "min-net": { type: "string" },
      from: { type: "string", multiple: true, default: [] },
      heartbeat: { type: "string" },
      once: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const given = positionals.length > 0;
  const paths = given ? positionals : [EPOCHS_DIR];
  const sources = new EpochSources(values.from);
  const every = parseDuration(values.every);
  // A timer cannot wait much longer than 24 days, and a keeper should not.
  if (every < 1000 || every > 86_400_000) throw new Error("--every must be between 1s and 1d");
  const batch = values.batch === undefined ? undefined : parseIndex(values.batch, "--batch");
  if (batch !== undefined && batch < 1) throw new Error("--batch must be at least 1");
  const minNet = values["min-net"] === undefined ? undefined : parseMinNet(values["min-net"]);
  const dryRun = values["dry-run"];
  const once = values.once || dryRun;
  // Stopping loses nothing: a claim already sent lands or not by itself.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => process.exit(0));
  const { engine, provider, address } = await connect();

  const say = (text: string) => console.log(`${iso(Date.now())}  ${text}`);
  say(
    dryRun
      ? `Dry run over ${paths.join(", ")}: nothing is submitted.`
      : `Keeper over ${paths.join(", ")}: ${once ? "one round" : `${values.every} between rounds`}, ` +
          `up to ${batch ?? `${DEFAULT_BATCH} (or a bounty's batch)`} leaf(s) per transaction, paid for by ${address}.`,
  );
  if (!dryRun) {
    say(
      minNet === "any"
        ? "Every recipient is paid, whatever a claim costs."
        : minNet !== undefined
          ? `A claim that would net less than ${formatAda(minNet)} ada is skipped.`
          : "Where a campaign pays a bounty, a claim that would lose money is skipped; the others are paid regardless.",
    );
  }
  if (values.from.length > 0) say(`Epoch files are also read from ${values.from.join(", ")}.`);
  let heartbeatFailed = false;
  let last: string | undefined;
  for (;;) {
    let pause = every;
    let failed = false;
    try {
      // Before the first epoch is posted there is no epochs/ folder yet.
      const local = epochFiles(given || existsSync(EPOCHS_DIR) ? paths : []);
      const remote = await sources.read();
      const files = withoutCopies([...local.files, ...remote.files]);
      const problems = [...local.problems, ...remote.problems];
      const report = await keeperRound(files, {
        engine,
        submit: async (built, claims) => {
          await built.sign();
          await built.submit();
          // Other operators may be at the same shards: know at once when one of them was first.
          await waitForClaim(provider, built.txHash, {
            engine: engine.engine.address,
            payer: address,
            spent: claims.map((c) => ({ txHash: c.shard.utxo.txHash, outputIndex: c.shard.utxo.outputIndex })),
          });
          return built.txHash;
        },
        ...(batch !== undefined && { batch }),
        ...(minNet !== undefined && { minNet }),
        dryRun,
        pause: () => sleep(2000),
        onClaim: (c) => {
          say(`${c.path}: claimed ${c.leaves} leaf(s) of shard ${c.shard} into vesting, tx ${c.txHash}`);
          if (c.earnings !== undefined) say(`  ${describeEarnings(c.earnings)}`);
        },
        onLost: (l) => say(`${l.path}: shard ${l.shard} went to another operator first; reading it again`),
      });
      if (report.claims.length > 0) {
        const leaves = report.claims.reduce((n, c) => n + c.leaves, 0);
        const earned = roundEarnings(report);
        say(
          `${leaves} leaf(s) claimed in ${report.claims.length} transaction(s)` +
            `${earned === undefined ? "" : `: ${describeEarnings(earned)}`}.`,
        );
      }
      const left = [...problems.map((p) => `${p.path}: not read: ${p.problem}`), ...describeRound(report)];
      const idle = files.length === 0 ? "No epoch files yet." : "Nothing to claim: every leaf in these files is paid.";
      const lines = left.length > 0 ? left : [idle];
      // Round after round the same lines would say nothing new.
      if (lines.join("\n") !== last) lines.forEach(say);
      last = lines.join("\n");
      pause = pauseAfter(report, Date.now(), every);
      // What a single round answers for: a path or the chain not read, a claim
      // that failed, a root that is not the file's, a leaf left open for no
      // other reason than earning too little or a race.
      failed = problems.length > 0 || roundFailed(dryRun ? { ...report, files: report.files.map((f) => ({ ...f, open: [] })) } : report);
    } catch (err) {
      // The chain could not be read. The next round asks again.
      failed = true;
      last = undefined;
      say(`Round failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Written after every round, good or bad: its age says whether the keeper is stuck.
    if (values.heartbeat !== undefined) {
      try {
        writeFileSync(values.heartbeat, `${iso(Date.now())}\n`);
      } catch (err) {
        // No reason to stop paying people: whatever watches the file sees it go stale.
        if (!heartbeatFailed) say(`The heartbeat file cannot be written: ${err instanceof Error ? err.message : String(err)}`);
        heartbeatFailed = true;
      }
    }
    if (once) {
      if (failed) process.exitCode = 1;
      return;
    }
    await sleep(pause);
  }
}

/** `items` in groups of at most `size`. */
function chunks<T>(items: T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let i = 0; i < items.length; i += size) groups.push(items.slice(i, i + size));
  return groups;
}

/** What a list of shards reads as: "shards 0, 2 of epoch 3". */
function shardList(shards: ShardUtxo[]): string {
  const epochs = [...new Set(shards.map((s) => s.datum.epoch))];
  return epochs
    .map((e) => `shard(s) ${shards.filter((s) => s.datum.epoch === e).map((s) => s.datum.shard).join(", ")} of epoch ${e}`)
    .join("; ");
}

/**
 * Veto `shards` (all of one campaign) in as few transactions as fit; each
 * returns everything its shards held to the funder.
 */
async function vetoShards(
  engine: CampaignEngine,
  provider: ChainProvider,
  address: string,
  shards: ShardUtxo[],
  by: "owner" | "guardian",
): Promise<void> {
  for (const batch of chunks(shards, engine.refundBatchSize())) {
    const txHash = await submit(await engine.veto(batch, { by }), provider, address);
    const refunded = batch.reduce((acc, s) => acc + s.datum.remaining, 0n);
    console.log(`Vetoed ${shardList(batch)}; refunded ${refunded}.`);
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
  // As few transactions as fit: each returns everything its shards held.
  for (const batch of chunks(expired, engine.refundBatchSize())) {
    const txHash = await submit(await engine.reclaim(batch), provider, address);
    const returned = batch.reduce((acc, s) => acc + s.datum.remaining, 0n);
    console.log(`Reclaimed ${shardList(batch)}: ${returned} back to the funder.`);
    console.log(`  tx: ${txHash}`);
  }
}

/** Close a campaign: everything it holds goes back to the funder's address. */
async function closeCommand(args: string[]): Promise<void> {
  const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
  const [id] = positionals;
  if (id === undefined) throw new Error("usage: close <campaign>");
  const { engine, provider, address } = await connect();
  const campaign = await engine.requireCampaign(id);
  const txHash = await submit(await engine.close(id), provider, address);
  const owner = addressToBech32(campaign.datum.owner, engine.builder.network.networkId);
  console.log(`Closed campaign ${id}; its unallocated ${campaign.datum.budget} went back to ${owner}.`);
  if (campaign.datum.bountyBudget > 0n) {
    console.log(`  with it, ${formatAda(campaign.datum.bountyBudget)} ada set aside for bounties`);
  }
  console.log(`  tx: ${txHash}`);
}

/**
 * The watcher. Recompute every root of a published epoch file and compare the
 * shards with those on chain; with --snapshots, also recompute the allocation
 * from those snapshots under the terms the campaign commits to, and compare
 * every leaf. With --veto, veto every shard found wrong while it is still
 * inside its window. Exits non-zero when anything is wrong, for a scheduler.
 */
async function verifyEpochCommand(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      snapshots: { type: "string" },
      terms: { type: "string" },
      veto: { type: "boolean" },
      as: { type: "string" },
    },
  });
  const [file] = positionals;
  if (file === undefined) {
    throw new Error("usage: verify-epoch <epoch-file> [--snapshots FILE [--terms FILE]] [--veto] [--as owner|guardian]");
  }
  if (values.terms !== undefined && values.snapshots === undefined) {
    throw new Error("--terms goes with --snapshots: the amounts are checked by recomputing them from snapshots");
  }
  const by = parseBy(values.as);
  const epoch = readEpochFile(file);
  const snapshots = values.snapshots === undefined ? undefined : snapshotsFromJson(readFileSync(values.snapshots, "utf-8"));
  const termsText = values.terms === undefined ? undefined : readTermsText(values.terms);
  const check = verifyEpoch(epoch);
  for (const problem of check.problems) console.log(`  file: ${problem}`);

  const { engine, provider, address } = await connect();
  const now = await engine.now();
  const onChain = await engine.shards(epoch.campaign, epoch.epoch);
  const wrong = new Set<number>();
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
      wrong.add(d.shard);
    }
  }
  if (onChain.length === 0) console.log("No live shard of this epoch on chain (vetoed or reclaimed).");

  // The leaves and shards against the campaign's own rules, and the campaign
  // and its schedule against its terms.
  let rulesKept = true;
  const campaign = await engine.campaign(epoch.campaign);
  const rules = onChain[0]?.datum ?? campaign?.datum;
  if (rules !== undefined) {
    const against = checkAgainstCampaign(epoch, rules);
    if (against.problems.length > 0) {
      rulesKept = false;
      console.log("The epoch breaks the campaign's rules:");
      for (const problem of against.problems) console.log(`  ${problem}`);
      for (const s of against.shards) wrong.add(s);
    }
    const extra = extraShards(epoch.shards.map((s) => s.leaves.length));
    if (extra > 0 && rules.bounty === 0n) {
      console.log(`Note: ${extra} shard(s) more than the leaves need (harmless: this campaign pays no bounty).`);
    }
  }
  const committedTo = campaign?.datum.terms ?? epoch.terms;
  const known =
    committedTo === undefined
      ? undefined
      : termsText !== undefined && termsHash(termsText) === committedTo
        ? termsFromJson(termsText)
        : localTerms(committedTo)?.terms;
  if (known === undefined) {
    console.log("The campaign's terms are not here, so its minimum and its schedule were not checked against them.");
  } else {
    // The campaign's own fault, not this epoch's: it fails the check, but there is nothing to veto.
    if (rules !== undefined && rules.minLeaf !== minLeafOf(known)) {
      rulesKept = false;
      console.log(`MINIMUM MISMATCH: the campaign records a minimum leaf of ${rules.minLeaf}, its terms ${minLeafOf(known)}.`);
    }
    const length = epochLengthOf(known);
    const opened = (await engine.shards(epoch.campaign)).map((s) => ({
      epoch: s.datum.epoch,
      claimableAt: s.datum.claimableAt,
    }));
    const early = length === undefined ? [] : checkSchedule({ epoch, length, opened });
    // Only a bounty makes many small epochs pay, so without one this is a note.
    const matters = (rules?.bounty ?? 0n) > 0n;
    for (const problem of early) console.log(`${matters ? "OFF SCHEDULE" : "Note"}: ${problem}.`);
    if (early.length > 0 && matters) {
      rulesKept = false;
      for (const shard of onChain) wrong.add(shard.datum.shard);
    }
  }

  // The amounts, against the terms the campaign commits to. Inputs that do not
  // fit together (another terms file, snapshots of another asset) give no
  // verdict on the epoch, so they fail the check but never veto.
  let inputsFit = true;
  let amountsFollow = true;
  if (snapshots !== undefined) {
    const committed = campaign?.datum.terms ?? epoch.terms;
    if (committed === undefined) {
      throw new Error("The campaign is closed and the epoch file records no terms: nothing to check the amounts against");
    }
    if (campaign === undefined) {
      console.log(`The campaign is closed: checking against the terms the epoch file records, ${committed}.`);
    }
    const text = termsText ?? localTerms(committed)?.text;
    if (text === undefined) {
      throw new Error(`No terms to check against: pass --terms FILE (there is no ${TERMS_DIR}/${committed}.json here)`);
    }
    const audit = auditEpoch({ epoch, committed, termsText: text, snapshots });
    if (audit.inputProblems.length > 0) {
      inputsFit = false;
      console.log("The inputs do not fit together, so the amounts were not checked:");
      for (const problem of audit.inputProblems) console.log(`  ${problem}`);
    } else if (!audit.ok) {
      amountsFollow = false;
      console.log("The amounts do not follow the terms:");
      for (const problem of audit.problems) console.log(`  ${problem}`);
      for (const s of audit.shards) wrong.add(s);
    } else {
      console.log(`Every amount follows the terms: ${audit.expected.length} beneficiaries, ${epoch.total} in all.`);
    }
  }

  if (wrong.size > 0 && values.veto) {
    const found = onChain.filter((s) => wrong.has(s.datum.shard));
    const pending = found.filter((s) => now < s.datum.claimableAt);
    if (pending.length < found.length) console.log(`${found.length - pending.length} wrong shard(s) are past their window.`);
    await vetoShards(engine, provider, address, pending, by);
  }
  if (!check.ok || bad.length > 0 || !inputsFit || !amountsFollow || !rulesKept) {
    process.exitCode = 1;
  } else if (snapshots === undefined) {
    console.log("Every root matches the published leaves.");
    console.log("Checked integrity only: pass --snapshots FILE (and the terms) to check the amounts as well.");
  } else {
    console.log("Every root matches the published leaves, and every amount follows the terms.");
  }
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
    // The terms themselves, when terms/<hash>.json is here and hashes right.
    const terms = summary.terms === undefined ? undefined : localTerms(summary.terms)?.terms;
    for (const line of formatCampaignSummary(summary, terms)) console.log(line);
  }
}

/** How deposits moved around a campaign, from snapshots files alone: no chain is read. */
function campaignImpact(args: string[]): void {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      start: { type: "string" },
      end: { type: "string" },
      launch: { type: "boolean", default: false },
      epoch: { type: "string", multiple: true, default: [] },
      "reward-ada": { type: "boolean", default: false },
      bounties: { type: "string" },
      compare: { type: "string", multiple: true, default: [] },
      after: { type: "string", multiple: true, default: ["7", "30", "90"] },
    },
  });
  if (positionals.length === 0 || values.start === undefined || values.end === undefined) {
    throw new Error("usage: campaign-impact <snapshots.json>... --start WHEN --end WHEN (see help)");
  }
  const read = (paths: string[]) => mergeSnapshots(paths.map((p) => snapshotsFromJson(readFileSync(p, "utf-8"))));
  const start = parseWhen(values.start, Date.now());
  const end = parseWhen(values.end, Date.now());
  const impact = measureImpact({
    series: read(positionals),
    start,
    end,
    launch: values.launch,
    ...(values.compare.length > 0 && { compare: read(values.compare) }),
    retention: values.after.map((d) => parseIndex(d, "--after")),
  });
  const epochs = values.epoch.map((p) => epochFromJson(readFileSync(p, "utf-8")));
  const cost = {
    ...(epochs.length > 0 && { rewards: rewardsOf(epochs, start, end) }),
    rewardIsAda: values["reward-ada"],
    ...(values.bounties !== undefined && { bounties: parseAmount(values.bounties, "--bounties") }),
  };
  for (const line of formatImpact(impact, cost, values.compare.length > 0)) console.log(line);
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
      terms: { type: "string" },
      out: { type: "string", default: "snapshots.json" },
      exclude: { type: "string", multiple: true },
      "allow-empty": { type: "boolean" },
    },
  });
  const usage =
    "usage: snapshot (--asset POLICY.NAME [--exclude CRED]... | --terms FILE) [--out FILE] [--allow-empty]";
  if ((values.asset === undefined) === (values.terms === undefined)) throw new Error(usage);
  if (values.terms !== undefined && values.exclude !== undefined) {
    throw new Error("--terms gives the exclusions; leave out --exclude");
  }
  // With --terms, the asset and the exclusions are the campaign's.
  const terms = values.terms === undefined ? undefined : readTermsFile(values.terms).terms;
  const asset = parseAsset(terms?.asset ?? values.asset!);
  const exclude = terms?.exclude ?? (values.exclude ?? []).map(parseCredential);
  // Read the file first: a malformed one fails before anything is fetched.
  const existing = existsSync(values.out) ? snapshotsFromJson(readFileSync(values.out, "utf-8")) : null;
  if (existing !== null && terms !== undefined) {
    // Under terms, the file may exclude no one the terms do not (its asset is
    // checked when the snapshot is appended).
    const outside = existing.exclude.filter((c) => !terms.exclude.some((t) => sameCredential(t, c)));
    if (outside.length > 0) {
      throw new Error(`${values.out} excludes ${outside.map(credentialText).join(", ")}, which the terms do not`);
    }
  }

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

/** One vesting position as `withdraw` lists it. */
function printPosition(p: VestingPosition): void {
  const state = p.fullyVested ? "fully vested" : `vesting until ${iso(p.datum.endTime)}`;
  console.log(`${p.utxo.txHash}#${p.utxo.outputIndex}: ${state} (since ${iso(p.datum.startTime)})`);
  for (const a of p.assets) {
    const unit = a.policyId === "" ? "lovelace" : `${a.policyId}.${a.assetName}`;
    console.log(
      `  ${unit}: vested ${a.vested} of ${a.total}, withdrawable now ${a.withdrawable}, still locked ${a.locked}`,
    );
  }
}

/**
 * Your vesting rewards: every vesting UTxO whose beneficiary is this wallet's
 * key, with what has vested, what can be withdrawn now and what stays locked.
 * Withdraws what has vested from the first (the one whose schedule ends
 * first), or from every one with --all, one transaction each, with the
 * contracts library's own claim.
 */
async function withdrawCommand(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: { all: { type: "boolean" } } });
  const env = requireEnv({ blueprint: false });
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  const me = paymentCredentialOf(address);
  const builder = new TxBuilder({ network: await resolveNetwork(env, provider), provider });
  const vesting = vestingScriptAddress(env.networkId);
  const now = await chainTime(provider);
  const { params } = await builder.chain();

  // Every UTxO at the vesting address that reads as a position of this key;
  // others' positions, and outputs that are not positions at all, are passed over.
  const positions = (await provider.fetchAddressUTxOs(vesting))
    .flatMap((u) => {
      try {
        return [readVestingPosition(u, now, params)];
      } catch {
        return [];
      }
    })
    .filter((p) => sameCredential(p.datum.beneficiary, me))
    .sort(
      (a, b) =>
        a.datum.endTime - b.datum.endTime ||
        `${a.utxo.txHash}#${a.utxo.outputIndex}`.localeCompare(`${b.utxo.txHash}#${b.utxo.outputIndex}`),
    );
  if (positions.length === 0) {
    console.log(`No vesting rewards for ${credentialText(me)}.`);
    return;
  }
  for (const position of positions) printPosition(position);

  const ready = positions.filter((p) => p.assets.some((a) => a.withdrawable > 0n));
  if (ready.length === 0) {
    console.log("Nothing to withdraw yet.");
    return;
  }
  for (const position of values.all ? ready : ready.slice(0, 1)) {
    // The continuing output keeps its real min-ada, which its datum takes above
    // the library's default. Measured at `now`; later, less stays locked, so
    // it is still enough.
    const parts = claimParts({
      vestingUtxo: toMeshUtxo(position.utxo),
      datum: position.datum,
      validFrom: await chainTime(provider),
      ...(position.minLovelace > 0n && { minUtxoLovelace: position.minLovelace }),
    });
    const txHash = await submit(await builder.build(parts, { payer: wallet }), provider, address);
    console.log(`Withdrew what has vested from ${position.utxo.txHash}#${position.utxo.outputIndex}.`);
    console.log(`  tx: ${txHash}`);
  }
  if (!values.all && ready.length > 1) {
    console.log(`${ready.length - 1} more position(s) have something to withdraw; --all takes every one.`);
  }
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
    case "keeper":
      return keeperCommand(args);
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
    case "campaign-impact":
      return campaignImpact(args);
    case "snapshot":
      return snapshotCommand(args);
    case "demo-token":
      return demoTokenCommand(args);
    case "withdraw":
      return withdrawCommand(args);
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
