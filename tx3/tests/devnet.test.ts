// Drives every template of ../main.tx3 on a devnet booted by `trix devnet`,
// against the engine validator compiled from ../../on-chain.
//
// The chain is real. The Settings instance is ContractsLibrary's own
// `settings_typed`, launched with a transaction; the engine is parameterized
// with that instance and with the library's linear vesting hash; and every
// transaction a template resolves to is signed, submitted and validated by the
// node, scripts included. A template passes when the node accepts its
// transaction and the chain then holds what the spec says it should, as the
// off-chain library's decoders read it back.
//
// What Tx3 cannot compute, the suite takes from the off-chain library, as a
// caller of the templates would: the campaign id, the Merkle sum tree and its
// proofs, the fee, the bitmaps and the recovery time.

import { appendFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  addressFromBech32,
  addressToBech32,
  buildTree,
  campaignId,
  type Credential,
  depositFee,
  emptyBitmap,
  type EngineParams,
  engineDatumFromCbor,
  engineScript,
  hasBundledBlueprint,
  type MerkleLeaf,
  nftName,
  type PlutusAddress,
  setClaimed,
  settingsRefFor,
  settingsScriptFor,
  type ShardDatum,
  shardTokenName,
  VESTING_HASH,
  vestingDatumFromCbor,
} from "devx-hackathon-2026-off-chain";
import { Party, type SubmittedTx, type TxBuilder } from "tx3-sdk";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { Client } from "../codegen/ts-client/campaign-engine/protocol";
import { DEVNET_POLL, type DevnetUtxo, type DevnetWallet, TrixDevnet } from "./devnet";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const ADA = 1_000_000n;

// The campaign. Times are short so that its whole life fits in a few minutes:
// the devnet makes a block every five seconds.
const BUDGET = 100n * ADA;
const TOP_UP = 50n * ADA;
const WINDOW_MS = 20_000;
const VEST_MS = 60_000;
const GRACE_MS = 60_000;
/** From creation to the claim deadline. */
const LIFETIME_MS = 150_000;
/** How long a transaction with an upper bound stays valid, in slots. */
const TTL_SLOTS = 20;

// Settings: a 2% fee, and a minimum window the campaign's clears.
const FEE_BPS = 200;
const MIN_WINDOW_MS = 1_000;

/**
 * Comfortably more than the min-ada of an output that carries a tag or a
 * vesting datum. A fee or a reward smaller than this is raised to it.
 */
const SMALL_OUTPUT = 2n * ADA;

const hexToBytes = (hex: string): Uint8Array => Buffer.from(hex, "hex");

// ------------------------------------------------- off-chain types to Tx3 args

const credentialArg = (c: Credential) =>
  c.kind === "key" ? { Key: { hash: hexToBytes(c.hash) } } : { Script: { hash: hexToBytes(c.hash) } };

function addressArg(a: PlutusAddress) {
  if (a.stake !== null && a.stake.kind !== "inline") throw new Error("pointer addresses are not used here");
  return {
    payment_credential: credentialArg(a.payment),
    stake_credential:
      a.stake === null ? { None: {} } : { Some: { value: { Inline: { credential: credentialArg(a.stake.credential) } } } },
  };
}

/** A UTxO's reference as the validator's `OutputReference`. */
const outRefArg = (utxo: { txHash: string; outputIndex: number }) => ({
  transaction_id: hexToBytes(utxo.txHash),
  output_index: utxo.outputIndex,
});

const shardDatumArg = (d: ShardDatum) => ({
  campaign: hexToBytes(d.campaign),
  epoch: d.epoch,
  shard: d.shard,
  root: hexToBytes(d.root),
  total: Number(d.total),
  remaining: Number(d.remaining),
  leaves: d.leaves,
  claimed: hexToBytes(d.claimed),
  claimable_at: d.claimableAt,
  claim_deadline: d.claimDeadline,
  owner: addressArg(d.owner),
  reward_policy: hexToBytes(d.rewardPolicy),
  reward_name: hexToBytes(d.rewardName),
  vest_start: d.vestStart,
  vest_end: d.vestEnd,
  recovery_time: d.recoveryTime,
});

/**
 * Strip the outer CBOR byte-string header: Mesh carries a script double
 * CBOR-encoded, and a Tx3 witness takes the single-CBOR flat script.
 */
function unwrapCbor(hex: string): string {
  const head = parseInt(hex.slice(0, 2), 16);
  if (head >> 5 !== 2) throw new Error("not a CBOR byte string");
  const info = head & 0x1f;
  const lengthBytes = info < 24 ? 0 : info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : -1;
  if (lengthBytes < 0) throw new Error("unsupported CBOR length");
  return hex.slice(2 + lengthBytes * 2);
}

// ------------------------------------------------------------------- the chain

let devnet: TrixDevnet;

let governor: DevnetWallet;
let funder: DevnetWallet;
let operator: DevnetWallet;
let guardian: DevnetWallet;
let relayer: DevnetWallet;
let stranger: DevnetWallet;
/** Receives fees. It never signs. */
let treasury: DevnetWallet;

let settingsRef: string;
let engineHash: string;
let engineAddress: string;
let vestingAddress: string;
let env: { engine_hash: string; engine_script: string };
let params: EngineParams;

/** A party that only receives: an address without a signer. */
const at = (address: string): Party => Party.address(address);

/**
 * A client with the engine's address bound. Each call binds the other parties
 * its template names, and no more: a wallet's `party` signs, `at` only receives.
 */
const engine = (): Client => new Client({ endpoint: devnet.trpUrl }, "local").withEngine(at(engineAddress));

// A template's runtime argument names are the snake_case ones of main.tx3;
// the generated parameter types spell them in camelCase, so calls go through
// this one cast.
type Call = (args: Record<string, unknown>) => TxBuilder;
const call = (c: Client, template: keyof Client): Call =>
  (args) => (c[template] as unknown as Call).call(c, args);

/**
 * With TX3_KEEP naming a file, every transaction a template resolves to is
 * appended to it with the node's verdict, for scripts/replay.mjs to evaluate
 * again with Aiken's simulator.
 */
const KEEP = process.env.TX3_KEEP;

/** resolve, sign and submit. The node validates the transaction on submission. */
async function send(builder: TxBuilder): Promise<SubmittedTx> {
  const resolved = await builder.env(env ?? {}).resolve();
  const signed = await resolved.sign();
  try {
    const submitted = await signed.submit();
    if (KEEP) appendFileSync(KEEP, `accepted ${resolved.txHex}\n`);
    return submitted;
  } catch (error) {
    if (KEEP) appendFileSync(KEEP, `refused ${resolved.txHex}\n`);
    throw error;
  }
}

/** `send`, then wait until the transaction is in a block. */
async function submit(builder: TxBuilder): Promise<void> {
  await (await send(builder)).waitForConfirmed(DEVNET_POLL);
}

/**
 * The node must refuse the transaction because a script fails, not for a
 * reason that would stop any transaction, and it must leave `guard` unspent.
 */
async function expectRejected(builder: TxBuilder, guard: { address: string; ref: string }): Promise<void> {
  let message = "";
  await expect(
    send(builder).catch((error: unknown) => {
      message = error instanceof Error ? error.message : String(error);
      throw error;
    }),
  ).rejects.toThrow();
  expect(message).toMatch(/script returned failure/);
  expect((await devnet.utxosOf(guard.address)).some((u) => u.ref === guard.ref)).toBe(true);
}

/**
 * Pay each wallet its amounts from the faucet, a UTxO per amount. The faucet
 * holds one UTxO, so each payment spends the change of the one before it:
 * they are sent in order and awaited together.
 */
async function fund(payments: [DevnetWallet, bigint[]][]): Promise<void> {
  const kit = new Client({ endpoint: devnet.trpUrl }, "local").withFaucet(devnet.faucet.party);
  const sent: SubmittedTx[] = [];
  for (const [wallet, amounts] of payments) {
    for (const amount of amounts) {
      sent.push(await send(call(kit, "devnetPay")({ destination: wallet.address, quantity: Number(amount) })));
    }
  }
  await Promise.all(sent.map((tx) => tx.waitForConfirmed(DEVNET_POLL)));
}

/** The UTxO at `address` holding the token `unit`. */
async function holding(address: string, unit: string): Promise<DevnetUtxo> {
  const found = (await devnet.utxosOf(address)).filter((u) => (u.assets[unit] ?? 0n) > 0n);
  if (found.length !== 1) throw new Error(`expected one UTxO holding ${unit} at ${address}, found ${found.length}`);
  return found[0]!;
}

async function refsAt(address: string): Promise<Set<string>> {
  return new Set((await devnet.utxosOf(address)).map((u) => u.ref));
}

async function newAt(address: string, before: Set<string>): Promise<DevnetUtxo[]> {
  return (await devnet.utxosOf(address)).filter((u) => !before.has(u.ref));
}

/** The tag an output carries: the output reference of the input it answers for. */
function tagOf(utxo: DevnetUtxo): string {
  // Constr 0 [bytes(32), int], in either CBOR form: d8799f 5820 <tx id>
  // <index> ff, or the definite-length d87982 5820 <tx id> <index>.
  const datum = utxo.inlineDatum ?? "";
  const match = datum.match(/^d879(?:9f|82)5820([0-9a-f]{64})([0-9a-f]{2})(?:ff)?$/);
  if (!match) throw new Error(`not an output reference: ${datum}`);
  return `${match[1]}#${parseInt(match[2]!, 16)}`;
}

// ----------------------------------------------------------------- the campaign

/** Three rewards. The second is smaller than a vesting output's min-ada. */
let leaves: MerkleLeaf[];

let id: string;
let ownerAddress: PlutusAddress;
let claimDeadline: number;

async function campaignUtxo() {
  const utxo = await holding(engineAddress, engineHash + nftName(id));
  const datum = engineDatumFromCbor(utxo.inlineDatum!);
  if (datum.type !== "Campaign") throw new Error("not a campaign datum");
  return { utxo, datum: datum.campaign };
}

/** The shard of `epoch`, read from the chain. */
async function shardUtxo(epoch: number) {
  const token = engineHash + shardTokenName(id);
  for (const utxo of await devnet.utxosOf(engineAddress)) {
    if (utxo.assets[token] !== 1n) continue;
    const datum = engineDatumFromCbor(utxo.inlineDatum!);
    if (datum.type === "Shard" && datum.shard.epoch === epoch) return { utxo, datum: datum.shard };
  }
  throw new Error(`no shard of epoch ${epoch}`);
}

/**
 * Build the post of the campaign's next epoch as one shard over `tree`.
 * `shift` moves `until_ms` away from the slot's time.
 */
async function postOf(tree: { root: string; total: bigint }, leafCount: number, shift = 0) {
  const campaign = await campaignUtxo();
  const c = campaign.datum;
  const untilSlot = (await devnet.tip()).slot + TTL_SLOTS;
  const untilMs = devnet.slotTimeMs(untilSlot);
  const claimableAt = untilMs + c.window;
  const recoveryTime = Math.max(claimableAt + c.vestDuration, c.claimDeadline) + c.recoveryGrace;
  const builder = call(engine().withOperator(operator.party), "postEpoch")({
    campaign_ref: campaign.utxo.ref,
    settings_ref: settingsRef,
    root: hexToBytes(tree.root),
    total: Number(tree.total),
    leaves: leafCount,
    empty_bitmap: hexToBytes(emptyBitmap(leafCount)),
    recovery_time: recoveryTime,
    until_slot: untilSlot,
    until_ms: untilMs + shift,
  });
  return { builder, epoch: c.nextEpoch, campaign, claimableAt, recoveryTime };
}

/** Build the claim of leaf `position` of `leaves` from the shard of `epoch`. */
async function claimOf(epoch: number, position: number, claimedAfter?: string) {
  const shard = await shardUtxo(epoch);
  const leaf = leaves[position]!;
  const proof = buildTree(leaves).proofs[position]!;
  const vestingLovelace = leaf.amount > SMALL_OUTPUT ? leaf.amount : SMALL_OUTPUT;
  const builder = call(engine().withRelayer(relayer.party).withVesting(at(vestingAddress)), "claim")({
    shard_ref: shard.utxo.ref,
    shard_datum: shardDatumArg(shard.datum),
    index: leaf.index,
    beneficiary: credentialArg(leaf.beneficiary),
    amount: Number(leaf.amount),
    proof: proof.map((step) => ({ hash: hexToBytes(step.hash), sum: Number(step.sum), left: step.left })),
    claimed_after: hexToBytes(claimedAfter ?? setClaimed(shard.datum.claimed, leaf.index)),
    vesting_lovelace: Number(vestingLovelace),
    since_slot: (await devnet.tip()).slot,
  });
  return { builder, shard, leaf, proof, vestingLovelace };
}

/** Until when a veto of a shard may stay valid: no later than its claims open. */
async function vetoUntil(shard: ShardDatum): Promise<number> {
  return Math.min((await devnet.tip()).slot + TTL_SLOTS, devnet.slotAtTimeMs(shard.claimableAt));
}

// The engine is compiled by the on-chain component. Without its blueprint
// there is no validator to run the templates against.
const suite = hasBundledBlueprint() ? describe.sequential : describe.skip;

suite("the campaign engine's Tx3 templates on a devnet", () => {
  beforeAll(async () => {
    devnet = await TrixDevnet.start(ROOT);
    if (KEEP) writeFileSync(KEEP, `slots ${devnet.slotConfig.zeroTimeMs} ${devnet.slotConfig.slotLengthMs}\n`);

    governor = devnet.wallet("governor");
    funder = devnet.wallet("funder");
    operator = devnet.wallet("operator");
    guardian = devnet.wallet("guardian");
    relayer = devnet.wallet("relayer");
    stranger = devnet.wallet("stranger");
    treasury = devnet.wallet("treasury");

    // Each signer gets UTxOs to pay from and one to pledge as collateral. The
    // funder's first is the campaign's seed, which pays for its creation.
    await fund([
      [governor, [20n * ADA, 5n * ADA]],
      [funder, [300n * ADA, 200n * ADA, 200n * ADA, 5n * ADA]],
      [operator, [50n * ADA, 5n * ADA]],
      [guardian, [20n * ADA, 5n * ADA]],
      [relayer, [50n * ADA, 5n * ADA]],
      [stranger, [20n * ADA, 5n * ADA]],
    ]);

    // Settings: ContractsLibrary's `settings_typed`, one-shot on a UTxO of the
    // governor's, holding the engine's parameters.
    const seed = (await devnet.utxosOf(governor.address)).find((u) => u.lovelace === 20n * ADA)!;
    const deployment = {
      seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
      authKeyHash: governor.keyHash,
      applyDelay: 0,
    };
    const settings = settingsRefFor(deployment, 0);
    params = {
      paused: false,
      feeBps: FEE_BPS,
      feeAddress: addressFromBech32(treasury.address),
      guardian: { kind: "key", hash: guardian.keyHash },
      minWindow: MIN_WINDOW_MS,
    };
    const kit = new Client({ endpoint: devnet.trpUrl }, "local")
      .withGovernor(governor.party)
      .withSettings(at(settings.address));
    await submit(
      call(kit, "devnetLaunchSettings")({
        seed: seed.ref,
        settings_hash: hexToBytes(settings.policyId),
        settings_script: hexToBytes(unwrapCbor(settingsScriptFor(deployment).code)),
        params: {
          paused: params.paused,
          fee_bps: params.feeBps,
          fee_address: addressArg(params.feeAddress),
          guardian: credentialArg(params.guardian),
          min_window: params.minWindow,
        },
      }),
    );
    settingsRef = (await holding(settings.address, settings.policyId + settings.tokenName)).ref;

    // The engine, bound to that Settings instance and to the library's vesting.
    const script = engineScript({ settingsPolicy: settings.policyId, settingsTokenName: settings.tokenName }, 0);
    engineHash = script.hash;
    engineAddress = script.address;
    vestingAddress = addressToBech32({ payment: { kind: "script", hash: VESTING_HASH }, stake: null }, 0);
    env = { engine_hash: script.hash, engine_script: unwrapCbor(script.script.code) };
  });

  afterAll(async () => {
    await devnet?.stop();
  });

  test("create_campaign locks the budget and pays the fee, tagged with the seed", async () => {
    const seed = (await devnet.utxosOf(funder.address)).find((u) => u.lovelace === 300n * ADA)!;
    id = campaignId(seed);
    ownerAddress = addressFromBech32(funder.address);
    const tip = await devnet.tip();
    claimDeadline = tip.timeMs + LIFETIME_MS;
    const fee = depositFee(BUDGET, params);
    const feesBefore = await refsAt(treasury.address);

    await submit(
      call(engine().withFunder(funder.party).withTreasury(at(treasury.address)), "createCampaign")({
        seed: seed.ref,
        seed_out_ref: outRefArg(seed),
        settings_ref: settingsRef,
        campaign_id: hexToBytes(id),
        owner: addressArg(ownerAddress),
        operator: credentialArg({ kind: "key", hash: operator.keyHash }),
        terms: hexToBytes("7e".repeat(32)),
        budget: Number(BUDGET),
        window: WINDOW_MS,
        vest_duration: VEST_MS,
        recovery_grace: GRACE_MS,
        claim_deadline: claimDeadline,
        fee_lovelace: Number(fee),
        until_slot: tip.slot + TTL_SLOTS,
      }),
    );

    const { utxo, datum } = await campaignUtxo();
    expect(datum).toEqual({
      id,
      owner: ownerAddress,
      operator: { kind: "key", hash: operator.keyHash },
      rewardPolicy: "",
      rewardName: "",
      terms: "7e".repeat(32),
      budget: BUDGET,
      window: WINDOW_MS,
      vestDuration: VEST_MS,
      recoveryGrace: GRACE_MS,
      claimDeadline,
      nextEpoch: 0,
    });
    // The NFT, the budget, and the output's min-ada on top of it as a deposit.
    expect(Object.keys(utxo.assets).sort()).toEqual([engineHash + nftName(id), "lovelace"].sort());
    expect(utxo.lovelace).toBeGreaterThan(BUDGET + ADA);
    expect(utxo.lovelace).toBeLessThan(BUDGET + 3n * ADA);

    const [feeOut] = await newAt(treasury.address, feesBefore);
    expect(feeOut!.lovelace).toBe(fee);
    expect(tagOf(feeOut!)).toBe(seed.ref);
  });

  test("top_up adds to the budget and pays the fee, tagged with the campaign input", async () => {
    const before = await campaignUtxo();
    // 2% of 50 ada is 1 ada, less than its output's min-ada: the output holds more.
    const fee = depositFee(TOP_UP, params);
    const feeLovelace = fee > SMALL_OUTPUT ? fee : SMALL_OUTPUT;
    const feesBefore = await refsAt(treasury.address);

    await submit(
      call(engine().withFunder(funder.party).withTreasury(at(treasury.address)), "topUp")({
        campaign_ref: before.utxo.ref,
        campaign_out_ref: outRefArg(before.utxo),
        settings_ref: settingsRef,
        amount: Number(TOP_UP),
        fee_lovelace: Number(feeLovelace),
      }),
    );

    const after = await campaignUtxo();
    expect(after.datum).toEqual({ ...before.datum, budget: BUDGET + TOP_UP });
    expect(after.utxo.assets).toEqual({ ...before.utxo.assets, lovelace: before.utxo.lovelace + TOP_UP });
    const [feeOut] = await newAt(treasury.address, feesBefore);
    expect(feeOut!.lovelace).toBe(feeLovelace);
    expect(tagOf(feeOut!)).toBe(before.utxo.ref);
  });

  test("top_up is refused when the fee is one lovelace short", async () => {
    const { utxo } = await campaignUtxo();
    // 2% of 150 ada is 3 ada, more than the output's min-ada, so only the
    // validator can object to 3 ada less one lovelace.
    const amount = 150n * ADA;
    await expectRejected(
      call(engine().withFunder(funder.party).withTreasury(at(treasury.address)), "topUp")({
        campaign_ref: utxo.ref,
        campaign_out_ref: outRefArg(utxo),
        settings_ref: settingsRef,
        amount: Number(amount),
        fee_lovelace: Number(depositFee(amount, params) - 1n),
      }),
      { address: engineAddress, ref: utxo.ref },
    );
  });

  test("post_epoch moves budget into a shard under a new shard token", async () => {
    leaves = [5n * ADA, ADA / 2n, 3n * ADA].map((amount, index) => ({
      index,
      beneficiary: { kind: "key", hash: devnet.wallet(`beneficiary-${index}`).keyHash },
      amount,
    }));
    const tree = buildTree(leaves);
    const post = await postOf(tree, leaves.length);
    await submit(post.builder);

    const campaign = await campaignUtxo();
    expect(campaign.datum).toEqual({
      ...post.campaign.datum,
      budget: post.campaign.datum.budget - tree.total,
      nextEpoch: 1,
    });
    expect(campaign.utxo.assets).toEqual({
      ...post.campaign.utxo.assets,
      lovelace: post.campaign.utxo.lovelace - tree.total,
    });

    const shard = await shardUtxo(0);
    expect(shard.datum).toEqual({
      campaign: id,
      epoch: 0,
      shard: 0,
      root: tree.root,
      total: tree.total,
      remaining: tree.total,
      leaves: 3,
      claimed: "00",
      claimableAt: post.claimableAt,
      claimDeadline,
      owner: ownerAddress,
      rewardPolicy: "",
      rewardName: "",
      vestStart: post.claimableAt,
      vestEnd: post.claimableAt + VEST_MS,
      recoveryTime: post.recoveryTime,
    });
    // One shard token, the total, and the output's min-ada on top as a deposit.
    expect(Object.keys(shard.utxo.assets).sort()).toEqual([engineHash + shardTokenName(id), "lovelace"].sort());
    expect(shard.utxo.lovelace).toBeGreaterThan(tree.total + ADA);
    expect(shard.utxo.lovelace).toBeLessThan(tree.total + 3n * ADA);
  });

  test("post_epoch is refused when until_ms is not the time of until_slot", async () => {
    const post = await postOf(buildTree(leaves), leaves.length, 1);
    await expectRejected(post.builder, { address: engineAddress, ref: post.campaign.utxo.ref });
  });

  test("claim is refused while the challenge window is open", async () => {
    const { builder, shard } = await claimOf(0, 0);
    await expectRejected(builder, { address: engineAddress, ref: shard.utxo.ref });
  });

  test("veto refunds a pending shard to the funder, tagged with the shard input", async () => {
    const tree = buildTree([{ index: 0, beneficiary: leaves[0]!.beneficiary, amount: 4n * ADA }]);
    const post = await postOf(tree, 1);
    await submit(post.builder);
    const shard = await shardUtxo(post.epoch);
    const veto = async (as: DevnetWallet) =>
      call(engine().withFunder(as.party), "veto")({
        shard_ref: shard.utxo.ref,
        shard_out_ref: outRefArg(shard.utxo),
        campaign_id: hexToBytes(id),
        until_slot: await vetoUntil(shard.datum),
      });

    // A stranger in the funder's place is not the owner the datum names.
    await expectRejected(await veto(stranger), { address: engineAddress, ref: shard.utxo.ref });

    const before = await refsAt(funder.address);
    await submit(await veto(funder));

    expect((await refsAt(engineAddress)).has(shard.utxo.ref)).toBe(false);
    // The funder's new UTxOs are the refund and the change of what paid the fee.
    const refund = (await newAt(funder.address, before)).find((u) => u.inlineDatum !== null)!;
    expect(tagOf(refund)).toBe(shard.utxo.ref);
    // Everything the shard held but its token: the total and the deposit.
    expect(refund.assets).toEqual({ lovelace: shard.utxo.lovelace });
  });

  test("veto_by_guardian refunds a pending shard on the guardian's signature alone", async () => {
    const tree = buildTree([{ index: 0, beneficiary: leaves[1]!.beneficiary, amount: 6n * ADA }]);
    const post = await postOf(tree, 1);
    await submit(post.builder);
    const shard = await shardUtxo(post.epoch);

    const before = await refsAt(funder.address);
    await submit(
      call(engine().withGuardian(guardian.party).withFunder(at(funder.address)), "vetoByGuardian")({
        shard_ref: shard.utxo.ref,
        shard_out_ref: outRefArg(shard.utxo),
        settings_ref: settingsRef,
        campaign_id: hexToBytes(id),
        until_slot: await vetoUntil(shard.datum),
      }),
    );

    expect((await refsAt(engineAddress)).has(shard.utxo.ref)).toBe(false);
    const refunds = await newAt(funder.address, before);
    expect(refunds.length).toBe(1);
    expect(tagOf(refunds[0]!)).toBe(shard.utxo.ref);
    expect(refunds[0]!.assets).toEqual({ lovelace: shard.utxo.lovelace });
  });

  test("claim pays one leaf into vesting and marks it in the shard", async () => {
    await devnet.waitForChainTimeMs((await shardUtxo(0)).datum.claimableAt);

    // The middle leaf: a proof of two steps, and a reward below its output's
    // min-ada, which the relayer makes up.
    const { builder, shard, leaf, proof, vestingLovelace } = await claimOf(0, 1);
    expect(proof.length).toBe(2);
    expect(vestingLovelace).toBeGreaterThan(leaf.amount);
    const before = await refsAt(vestingAddress);
    await submit(builder);

    const after = await shardUtxo(0);
    expect(after.datum).toEqual({ ...shard.datum, claimed: "40", remaining: shard.datum.remaining - leaf.amount });
    expect(after.utxo.assets).toEqual({ ...shard.utxo.assets, lovelace: shard.utxo.lovelace - leaf.amount });

    const locks = await newAt(vestingAddress, before);
    expect(locks.length).toBe(1);
    expect(locks[0]!.assets).toEqual({ lovelace: vestingLovelace });
    expect(vestingDatumFromCbor(locks[0]!.inlineDatum!)).toEqual({
      beneficiary: leaf.beneficiary,
      locker: ownerAddress.payment,
      vesting: [{ policyId: "", assetName: "", total: leaf.amount }],
      startTime: shard.datum.vestStart,
      endTime: shard.datum.vestEnd,
      recoveryTime: shard.datum.recoveryTime,
    });
  });

  test("claim is refused for a leaf already paid", async () => {
    const { datum } = await shardUtxo(0);
    const { builder, shard } = await claimOf(0, 1, datum.claimed);
    await expectRejected(builder, { address: engineAddress, ref: shard.utxo.ref });
  });

  test("claim pays a second leaf of the same shard", async () => {
    const { builder, shard, leaf } = await claimOf(0, 2);
    await submit(builder);
    const after = await shardUtxo(0);
    expect(after.datum).toEqual({ ...shard.datum, claimed: "60", remaining: shard.datum.remaining - leaf.amount });
    expect(after.utxo.assets).toEqual({ ...shard.utxo.assets, lovelace: shard.utxo.lovelace - leaf.amount });
  });

  test("reclaim returns what a shard still holds to the funder after the deadline", async () => {
    const shard = await shardUtxo(0);
    const reclaim = async () =>
      call(engine().withRelayer(relayer.party).withFunder(at(funder.address)), "reclaim")({
        shard_ref: shard.utxo.ref,
        shard_out_ref: outRefArg(shard.utxo),
        campaign_id: hexToBytes(id),
        since_slot: (await devnet.tip()).slot,
      });

    // Before the deadline the validator refuses.
    await expectRejected(await reclaim(), { address: engineAddress, ref: shard.utxo.ref });

    await devnet.waitForChainTimeMs(claimDeadline);
    const before = await refsAt(funder.address);
    await submit(await reclaim());

    expect((await refsAt(engineAddress)).has(shard.utxo.ref)).toBe(false);
    const refunds = await newAt(funder.address, before);
    expect(refunds.length).toBe(1);
    expect(tagOf(refunds[0]!)).toBe(shard.utxo.ref);
    // The first leaf was never claimed: its reward comes back with the deposit.
    expect(shard.datum.remaining).toBe(leaves[0]!.amount);
    expect(refunds[0]!.assets).toEqual({ lovelace: shard.utxo.lovelace });
  });

  test("close burns the NFT and pays the unallocated budget to the funder", async () => {
    const campaign = await campaignUtxo();
    // Three epochs took 8.5, 4 and 6 ada out of the budget. The two vetoed
    // ones went back to the funder, not into the budget.
    expect(campaign.datum.budget).toBe(BUDGET + TOP_UP - 18n * ADA - ADA / 2n);

    const before = await refsAt(funder.address);
    await submit(
      call(engine().withFunder(funder.party), "close")({
        campaign_ref: campaign.utxo.ref,
        campaign_out_ref: outRefArg(campaign.utxo),
      }),
    );

    // Nothing of the campaign is left at the engine.
    expect(await devnet.utxosOf(engineAddress)).toEqual([]);
    const payout = (await newAt(funder.address, before)).find((u) => u.inlineDatum !== null)!;
    expect(tagOf(payout)).toBe(campaign.utxo.ref);
    // Everything the campaign held but its NFT: the budget and the deposit.
    expect(payout.assets).toEqual({ lovelace: campaign.utxo.lovelace });
  });
});
