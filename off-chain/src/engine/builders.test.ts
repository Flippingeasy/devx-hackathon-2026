import {
  type BuiltTx,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  TxBuilder,
  type Utxo,
} from "@meshsdk/core";
import { SETTINGS_TOKEN_NAME, settingsDatumToData } from "@contracts-library/meshjs";
import { beforeAll, describe, expect, it } from "vitest";

import { isClaimed } from "./bits.js";
import {
  type BuildContext,
  claim,
  close,
  createCampaign,
  deployReferenceScript,
  depositFee,
  postEpoch,
  readCampaign,
  readShard,
  reclaim,
  type SettingsUtxo,
  type ShardUtxo,
  topUp,
  veto,
} from "./builders.js";
import {
  addressFromBech32,
  addressToBech32,
  type Credential,
  type EngineParams,
  protocolSettingsToData,
  toCbor,
} from "./data.js";
import { buildEpoch, claimItem, type Epoch, shardSpecs } from "./rewards.js";
import { campaignId, engineScript, hasBundledBlueprint, nftName, shardTokenName } from "./script.js";

// Every engine transaction, built offline against the real validator. The
// builder has protocol parameters and cost models but no provider, and its
// local evaluator runs the bundled engine script on each transaction, so a
// build that the validator would reject fails here with EVALUATION_FAILED.
// Nothing is signed or submitted; the UTxOs are made up, and each build spends
// the outputs of the one before, as the chain would.

const NOW = 1_800_000_000_000; // a POSIX time on preprod's slot clock
const MINUTE = 60_000;
const DAY = 86_400_000;

const key = (byte: string): Credential => ({ kind: "key", hash: byte.repeat(28) });
const enterprise = (c: Credential) => addressToBech32({ payment: c, stake: null }, 0);

const OWNER = key("0a");
const OPERATOR = key("0b");
const GUARDIAN = key("0c");
const FEES = key("0d");
const ALICE = key("a1");
const BOB = key("b2");
const CAROL: Credential = { kind: "script", hash: "c3".repeat(28) };
const DAVE = key("d4");
const ERIN = key("e5");

const REWARD = { policyId: "ab".repeat(28), assetName: "524557" }; // "REW"
const REWARD_UNIT = REWARD.policyId + REWARD.assetName;
const ADA = { policyId: "", assetName: "" };

const SETTINGS_POLICY = "5e".repeat(28);
const PARAMS: EngineParams = {
  paused: false,
  feeBps: 100,
  feeAddress: addressFromBech32(enterprise(FEES)),
  guardian: GUARDIAN,
  minWindow: MINUTE,
};

const bundled = hasBundledBlueprint();
const engine = bundled
  ? engineScript({ settingsPolicy: SETTINGS_POLICY, settingsTokenName: SETTINGS_TOKEN_NAME }, 0)
  : (undefined as never);

let counter = 0;
/** A made-up UTxO with a fresh transaction hash. */
function utxo(address: string, value: Utxo["value"], datumCbor?: string): Utxo {
  counter += 1;
  return {
    txHash: counter.toString(16).padStart(64, "0"),
    outputIndex: 0,
    address,
    value,
    ...(datumCbor !== undefined && { datum: { type: "inline", data: { type: "CBOR", content: datumCbor } } }),
  } as Utxo;
}

function settingsUtxo(params: EngineParams): SettingsUtxo {
  const datum = settingsDatumToData({ current: protocolSettingsToData(params), next: null, nextApply: null });
  return {
    utxo: utxo(enterprise({ kind: "script", hash: "5f".repeat(28) }), {
      lovelace: 5_000_000n,
      [SETTINGS_POLICY + SETTINGS_TOKEN_NAME]: 1n,
    }, toCbor(datum)),
    params,
  };
}

/** The owner's wallet, as a snapshot: plenty of ada and reward tokens, and a collateral UTxO. */
const ownerAddress = enterprise(OWNER);
const payer = () => ({
  changeAddress: ownerAddress,
  utxos: [
    utxo(ownerAddress, { lovelace: 10_000_000_000n, [REWARD_UNIT]: 100_000_000n }),
    utxo(ownerAddress, { lovelace: 50_000_000n }),
  ],
});

function context(referenceScript?: Utxo): BuildContext {
  return {
    builder: new TxBuilder({
      network: "preprod",
      params: DEFAULT_PROTOCOL_PARAMETERS,
      costModels: [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST],
    }),
    engine,
    payer: payer(),
    ...(referenceScript && { referenceScript }),
  };
}

const outputLabelled = (built: BuiltTx, label: string) => {
  const out = built.outputs.find((o) => o.label === label);
  if (out === undefined) throw new Error(`no output ${label}`);
  return out;
};

const REJECTED = { code: "EVALUATION_FAILED" };

(bundled ? describe : describe.skip)("engine transactions against the validator", () => {
  const settings = settingsUtxo(PARAMS);
  const ctx = context();

  async function newCampaign(reward = REWARD, budget = 1_000_000n, window = 10 * MINUTE) {
    const created = await createCampaign(ctx, {
      settings,
      owner: ownerAddress,
      operator: OPERATOR,
      reward,
      budget,
      window,
      vestDuration: DAY,
      recoveryGrace: DAY,
      claimDeadline: NOW + 30 * DAY,
      now: NOW,
    });
    return { ...created, campaign: readCampaign(outputLabelled(created.built, "campaign"), engine) };
  }

  /** Five rewards over two shards (3 + 2 leaves). */
  function epochOf(id: string, n: number): Epoch {
    return buildEpoch({
      campaign: id,
      epoch: n,
      maxLeaves: 3,
      allocations: [ALICE, BOB, CAROL, DAVE, ERIN].map((beneficiary, i) => ({
        beneficiary,
        amount: BigInt(1_000 * (i + 1)),
      })),
    });
  }

  const shardsOf = (built: BuiltTx, n: number): ShardUtxo[] =>
    Array.from({ length: n }, (_, i) => readShard(outputLabelled(built, `shard-${i}`), engine));

  it("creates a campaign: NFT minted, budget locked, fee paid", async () => {
    const { built, campaignId: id, campaign } = await newCampaign();
    // The seed is the payer's first UTxO, and the transaction spends it.
    const seed = (ctx.payer as { utxos: readonly Utxo[] }).utxos[0]!;
    expect(built.inputs.map((i) => i.txHash)).toContain(seed.txHash);
    expect(id).toBe(campaignId(seed));
    expect(campaign.datum).toMatchObject({ budget: 1_000_000n, nextEpoch: 0, window: 10 * MINUTE });
    expect(campaign.utxo.value[REWARD_UNIT]).toBe(1_000_000n);
    expect(campaign.utxo.value[engine.hash + nftName(id)]).toBe(1n);
    expect(outputLabelled(built, "fee").value[REWARD_UNIT]).toBe(10_000n);
    expect(outputLabelled(built, "fee").address).toBe(enterprise(FEES));
    expect(built.redeemers.map((r) => r.tag)).toEqual(["MINT"]);
  });

  it("refuses to create while paused, or with a window below the minimum", async () => {
    const paused = settingsUtxo({ ...PARAMS, paused: true });
    await expect(
      createCampaign(ctx, {
        settings: paused,
        owner: ownerAddress,
        operator: OPERATOR,
        reward: REWARD,
        budget: 1n,
        window: MINUTE,
        vestDuration: DAY,
        recoveryGrace: DAY,
        claimDeadline: NOW + DAY,
        now: NOW,
      }),
    ).rejects.toThrow(/paused/);
    await expect(newCampaign(REWARD, 1n, MINUTE - 1)).rejects.toThrow(/window/);
  });

  it("tops up, posts an epoch, claims a batch, vetoes, reclaims and closes", async () => {
    const { campaignId: id, campaign } = await newCampaign();

    // Top up: the budget grows by the amount; the fee is paid on it.
    const topped = await topUp(ctx, { settings, campaign, amount: 500_000n });
    const afterTopUp = readCampaign(outputLabelled(topped, "campaign"), engine);
    expect(afterTopUp.datum.budget).toBe(1_500_000n);
    expect(afterTopUp.utxo.value[REWARD_UNIT]).toBe(1_500_000n);
    expect(outputLabelled(topped, "fee").value[REWARD_UNIT]).toBe(5_000n);

    // Post epoch 0: two shards; claims open one window after the upper bound.
    const epoch = epochOf(id, 0);
    const posted = await postEpoch(ctx, {
      settings,
      campaign: afterTopUp,
      shards: shardSpecs(epoch),
      now: NOW,
      ttlMs: 5 * MINUTE,
    });
    expect(posted.epoch).toBe(0);
    expect(posted.claimableAt).toBe(posted.built.validity!.until! + 10 * MINUTE);
    const afterPost = readCampaign(outputLabelled(posted.built, "campaign"), engine);
    expect(afterPost.datum).toMatchObject({ budget: 1_500_000n - epoch.total, nextEpoch: 1 });
    const [shard0, shard1] = shardsOf(posted.built, 2);
    expect(shard0!.datum).toMatchObject({
      epoch: 0,
      shard: 0,
      root: epoch.shards[0]!.root,
      total: 6_000n,
      remaining: 6_000n,
      leaves: 3,
      claimed: "00",
      claimableAt: posted.claimableAt,
      vestStart: posted.claimableAt,
      vestEnd: posted.claimableAt + DAY,
      recoveryTime: posted.claimableAt + 2 * DAY,
    });
    expect(shard1!.utxo.value[REWARD_UNIT]).toBe(9_000n);
    expect(shard1!.utxo.value[engine.hash + shardTokenName(id)]).toBe(1n);

    // Claims are not open yet.
    const leaves0 = epoch.shards[0]!.leaves;
    await expect(
      claim(ctx, { claims: [{ shard: shard0!, items: [claimItem(leaves0[0]!)] }], now: posted.claimableAt - 1 }),
    ).rejects.toThrow(/opens for claims/);

    // A batch of two leaves of shard 0, into two vesting outputs, in order.
    const claimed = await claim(ctx, {
      claims: [{ shard: shard0!, items: [claimItem(leaves0[0]!), claimItem(leaves0[2]!)] }],
      now: posted.claimableAt,
    });
    const cont = readShard(outputLabelled(claimed, "continuation-0"), engine);
    expect(cont.datum.remaining).toBe(6_000n - 1_000n - 3_000n);
    expect([0, 1, 2].map((i) => isClaimed(cont.datum.claimed, i))).toEqual([true, false, true]);
    expect(cont.utxo.value[REWARD_UNIT]).toBe(2_000n);
    const contIx = claimed.outputs.findIndex((o) => o.label === "continuation-0");
    expect(claimed.outputs[contIx + 1]!.value[REWARD_UNIT]).toBe(1_000n);
    expect(claimed.outputs[contIx + 2]!.value[REWARD_UNIT]).toBe(3_000n);
    expect(claimed.outputs[contIx + 1]!.address).toBe(
      addressToBech32({ payment: { kind: "script", hash: engine.params.vestingHash }, stake: null }, 0),
    );

    // Claiming leaf 0 again: refused off chain, and by the validator when forced.
    await expect(
      claim(ctx, { claims: [{ shard: cont, items: [claimItem(leaves0[0]!)] }], now: posted.claimableAt }),
    ).rejects.toThrow(/already claimed/);
    const forged = { utxo: cont.utxo, datum: { ...cont.datum, claimed: "00", remaining: 6_000n } };
    await expect(
      claim(ctx, { claims: [{ shard: forged, items: [claimItem(leaves0[0]!)] }], now: posted.claimableAt }),
    ).rejects.toMatchObject(REJECTED);

    // An inflated amount fails the proof, off chain and on chain.
    const inflated = { ...claimItem(leaves0[1]!), amount: 2_001n };
    await expect(
      claim(ctx, { claims: [{ shard: cont, items: [inflated] }], now: posted.claimableAt }),
    ).rejects.toThrow(/does not verify/);

    // The guardian vetoes shard 1 inside the window: token burnt, funds back to the owner.
    const vetoed = await veto(ctx, { shard: shard1!, now: NOW + MINUTE, by: "guardian", settings });
    expect(vetoed.signers.keyHashes).toContain(GUARDIAN.hash);
    expect(outputLabelled(vetoed, "refund").address).toBe(ownerAddress);
    expect(outputLabelled(vetoed, "refund").value[REWARD_UNIT]).toBe(9_000n);
    expect(vetoed.validity!.until!).toBeLessThanOrEqual(shard1!.datum.claimableAt);
    // ...but not once claims are open.
    await expect(veto(ctx, { shard: shard1!, now: shard1!.datum.claimableAt })).rejects.toThrow(/window has closed/);

    // Reclaim: only after the deadline, then everything left goes to the owner.
    await expect(reclaim(ctx, { shard: cont, now: NOW + 29 * DAY })).rejects.toThrow(/deadline/);
    const reclaimed = await reclaim(ctx, { shard: cont, now: NOW + 30 * DAY });
    expect(outputLabelled(reclaimed, "refund").value[REWARD_UNIT]).toBe(2_000n);
    expect(reclaimed.validity!.from!).toBeGreaterThanOrEqual(NOW + 30 * DAY);

    // Close: NFT burnt, the unallocated budget withdrawn.
    const closed = await close(ctx, { campaign: afterPost });
    expect(outputLabelled(closed, "withdrawal").value[REWARD_UNIT]).toBe(1_500_000n - epoch.total);
    expect(closed.signers.keyHashes).toContain(OWNER.hash);
  });

  it("lets the validator refuse what the builders refuse", async () => {
    const { campaignId: id, campaign } = await newCampaign();
    const epoch = epochOf(id, 0);
    const posted = await postEpoch(ctx, { settings, campaign, shards: shardSpecs(epoch), now: NOW });
    const [shard0] = shardsOf(posted.built, 2);

    // A claim before claims open (the datum forged so the off-chain check passes).
    const early = { utxo: shard0!.utxo, datum: { ...shard0!.datum, claimableAt: NOW } };
    await expect(
      claim(ctx, { claims: [{ shard: early, items: [claimItem(epoch.shards[0]!.leaves[0]!)] }], now: NOW }),
    ).rejects.toMatchObject(REJECTED);

    // A veto after claims open (forged the other way).
    const late = { utxo: shard0!.utxo, datum: { ...shard0!.datum, claimableAt: shard0!.datum.claimableAt + DAY } };
    await expect(veto(ctx, { shard: late, now: shard0!.datum.claimableAt + MINUTE })).rejects.toMatchObject(REJECTED);

    // A reclaim before the deadline.
    const soon = { utxo: shard0!.utxo, datum: { ...shard0!.datum, claimDeadline: NOW } };
    await expect(reclaim(ctx, { shard: soon, now: NOW })).rejects.toMatchObject(REJECTED);

    // Posting while Settings is paused (the builder told otherwise).
    const paused = { utxo: settingsUtxo({ ...PARAMS, paused: true }).utxo, params: PARAMS };
    await expect(
      postEpoch(ctx, { settings: paused, campaign, shards: shardSpecs(epoch), now: NOW }),
    ).rejects.toMatchObject(REJECTED);
  });

  it("claims from two shards in one transaction", async () => {
    const { campaignId: id, campaign } = await newCampaign();
    const epoch = epochOf(id, 0);
    const posted = await postEpoch(ctx, { settings, campaign, shards: shardSpecs(epoch), now: NOW });
    const [shard0, shard1] = shardsOf(posted.built, 2);
    const built = await claim(ctx, {
      claims: [
        { shard: shard1!, items: epoch.shards[1]!.leaves.map(claimItem) },
        { shard: shard0!, items: [claimItem(epoch.shards[0]!.leaves[1]!)] },
      ],
      now: posted.claimableAt + MINUTE,
    });
    expect(built.redeemers.filter((r) => r.tag === "SPEND")).toHaveLength(2);
    expect(readShard(outputLabelled(built, "continuation-0"), engine).datum.remaining).toBe(0n);
    expect(readShard(outputLabelled(built, "continuation-1"), engine).datum.remaining).toBe(4_000n);
  });

  it("charges the rounded-up fee on a small top-up", async () => {
    // 1% of 49 units is 0.49 of a unit; the validator wants one unit.
    const { campaign } = await newCampaign();
    const topped = await topUp(ctx, { settings, campaign, amount: 49n });
    expect(outputLabelled(topped, "fee").value[REWARD_UNIT]).toBe(1n);
    expect(readCampaign(outputLabelled(topped, "campaign"), engine).datum.budget).toBe(1_000_049n);
  });

  it("works with ada as the reward, keeping each output's min-ada as a deposit", async () => {
    const { campaignId: id, campaign } = await newCampaign(ADA, 50_000_000n);
    // The budget sits on top of the campaign output's min-ada.
    const campaignDeposit = campaign.utxo.value.lovelace! - 50_000_000n;
    expect(campaignDeposit).toBeGreaterThan(1_000_000n);
    const epoch = buildEpoch({
      campaign: id,
      epoch: 0,
      allocations: [
        { beneficiary: ALICE, amount: 300_000n }, // below min-ada: the relayer tops it up
        { beneficiary: BOB, amount: 9_700_000n },
      ],
    });
    const posted = await postEpoch(ctx, { settings, campaign, shards: shardSpecs(epoch), now: NOW });
    const [shard] = shardsOf(posted.built, 1);
    const shardDeposit = shard!.utxo.value.lovelace! - 10_000_000n;
    expect(shardDeposit).toBeGreaterThan(1_000_000n);
    // The campaign keeps its deposit after allocating.
    expect(readCampaign(outputLabelled(posted.built, "campaign"), engine).utxo.value.lovelace).toBe(
      40_000_000n + campaignDeposit,
    );
    const claimed = await claim(ctx, {
      claims: [{ shard: shard!, items: epoch.shards[0]!.leaves.map(claimItem) }],
      now: posted.claimableAt,
    });
    const vesting = claimed.outputs.filter((o) => o.label?.startsWith("vesting-"));
    expect(vesting[0]!.value.lovelace).toBeGreaterThan(300_000n);
    expect(vesting[1]!.value.lovelace).toBe(9_700_000n);
    // Everything is claimed, and the shard still stands on its own deposit:
    // the last claimant added nothing to it.
    const drained = readShard(outputLabelled(claimed, "continuation-0"), engine);
    expect(drained.datum.remaining).toBe(0n);
    expect(drained.utxo.value.lovelace).toBe(shardDeposit);
  });

  it("computes the fee as the validator does: rounded up, at a rate capped at 10%", () => {
    expect(depositFee(1_000_000n, PARAMS)).toBe(10_000n);
    expect(depositFee(49n, { ...PARAMS, feeBps: 200 })).toBe(1n);
    expect(depositFee(10_000n, { ...PARAMS, feeBps: 5_000 })).toBe(1_000n);
    expect(depositFee(10_000n, { ...PARAMS, feeBps: 0 })).toBe(0n);
  });

  it("uses a deployed reference script", async () => {
    const deployed = await deployReferenceScript(ctx);
    const reference = deployed.built.outputs[deployed.outRef.outputIndex]!;
    expect(reference.address).toBe(engine.address);
    expect(reference.script?.hash).toBe(engine.hash);
    const withRef = context(reference);

    const created = await createCampaign(withRef, {
      settings,
      owner: ownerAddress,
      operator: OPERATOR,
      reward: REWARD,
      budget: 1_000_000n,
      window: MINUTE,
      vestDuration: DAY,
      recoveryGrace: DAY,
      claimDeadline: NOW + 30 * DAY,
      now: NOW,
    });
    const campaign = readCampaign(outputLabelled(created.built, "campaign"), engine);
    // The largest epoch: 16 shards of 2,048 leaves each.
    const shards = Array.from({ length: 16 }, (_, i) => ({
      root: i.toString(16).padStart(64, "0"),
      total: 100n,
      leaves: 2048,
    }));
    const posted = await postEpoch(withRef, { settings, campaign, shards, now: NOW });
    expect(posted.built.referenceInputs.map((u) => u.txHash)).toContain(reference.txHash);
    expect(posted.built.tx.length / 2).toBeLessThan(DEFAULT_PROTOCOL_PARAMETERS.maxTxSize);
    // Without the reference script the engine's bytes would be in every transaction.
    expect(created.built.tx.length).toBeLessThan((await newCampaign()).built.tx.length);
  });
});
