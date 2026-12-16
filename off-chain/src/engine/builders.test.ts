import {
  type BuiltTx,
  core,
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
import { claimEarnings, TARGET_NET } from "./bounty.js";
import {
  asShard,
  type BuildContext,
  claim,
  close,
  createCampaign,
  deployReferenceScript,
  depositFee,
  largestBatch,
  postEpoch,
  quoteClaim,
  type QuoteTerms,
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
  feeTagToData,
  fromCbor,
  outRefFromData,
  protocolSettingsToData,
  toCbor,
} from "./data.js";
import { buildEpoch, claimItem, type Epoch, shardSpecs } from "./rewards.js";
import { campaignId, engineScript, hasBundledBlueprint, nftName, shardTokenName } from "./script.js";
import { termsHash, termsToJson } from "./terms.js";

// Every engine transaction, built offline against the real validator. The
// builder has protocol parameters and cost models but no provider, and its
// local evaluator runs the bundled engine script on each transaction, so a
// build that the validator would reject fails here with EVALUATION_FAILED.
// Nothing is signed or submitted; the UTxOs are made up, and each build spends
// the outputs of the one before, as the chain would.

const NOW = 1_800_000_000_000; // a POSIX time on preprod's slot clock
const MINUTE = 60_000;
const DAY = 86_400_000;

/** The hash every campaign here commits to: terms rewarding holders of a made-up LP token. */
const TERMS = termsHash(
  termsToJson({ version: 1, name: "LP holders", asset: `${"cd".repeat(28)}.4c50`, exclude: [], weight: "balance-time" }),
);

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

/** The output reference an output is tagged with (its inline datum), or undefined. */
const tagOf = (out: { datum?: Utxo["datum"] }) =>
  out.datum?.type === "inline" ? outRefFromData(fromCbor(out.datum.data.content)) : undefined;
const refOf = (u: Utxo) => ({ txHash: u.txHash, outputIndex: u.outputIndex });

/** The datum of a fee output that answers for `payer`: it names this engine too. */
const feeTag = (payer: Utxo) => ({
  type: "inline",
  data: { type: "CBOR", content: toCbor(feeTagToData(engine.hash, refOf(payer))) },
});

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
      terms: TERMS,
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
    expect(campaign.datum).toMatchObject({ budget: 1_000_000n, nextEpoch: 0, window: 10 * MINUTE, terms: TERMS });
    expect(campaign.utxo.value[REWARD_UNIT]).toBe(1_000_000n);
    expect(campaign.utxo.value[engine.hash + nftName(id)]).toBe(1n);
    expect(outputLabelled(built, "fee").value[REWARD_UNIT]).toBe(10_000n);
    expect(outputLabelled(built, "fee").address).toBe(enterprise(FEES));
    // The fee answers for the seed.
    expect(outputLabelled(built, "fee").datum).toEqual(feeTag(seed));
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
        terms: TERMS,
        budget: 1n,
        window: MINUTE,
        vestDuration: DAY,
        recoveryGrace: DAY,
        claimDeadline: NOW + DAY,
        now: NOW,
      }),
    ).rejects.toThrow(/paused/);
    await expect(newCampaign(REWARD, 1n, MINUTE - 1)).rejects.toThrow(/window/);
    // A campaign commits to a 32-byte terms hash, nothing shorter.
    await expect(
      createCampaign(ctx, {
        settings,
        owner: ownerAddress,
        operator: OPERATOR,
        reward: REWARD,
        terms: "7e7e7e",
        budget: 1n,
        window: MINUTE,
        vestDuration: DAY,
        recoveryGrace: DAY,
        claimDeadline: NOW + DAY,
        now: NOW,
      }),
    ).rejects.toThrow(/terms hash/);
  });

  it("refuses at creation what the validator refuses: no window, a malformed operator, a pointer owner", async () => {
    const lenient = settingsUtxo({ ...PARAMS, minWindow: -DAY });
    const args = {
      settings: lenient,
      owner: ownerAddress,
      operator: OPERATOR,
      reward: REWARD,
      terms: TERMS,
      budget: 1_000n,
      window: MINUTE,
      vestDuration: DAY,
      recoveryGrace: DAY,
      claimDeadline: NOW + DAY,
      now: NOW,
    };
    // Settings would allow a window of zero; the engine does not.
    await expect(createCampaign(ctx, { ...args, window: 0 })).rejects.toThrow(/positive/);
    await expect(createCampaign(ctx, { ...args, operator: { kind: "key", hash: "0b0b" } })).rejects.toThrow(
      /operator/,
    );
    const pointer = core.PointerAddress.fromCredentials(
      0,
      { type: core.CredentialType.KeyHash, hash: core.Hash28ByteBase16(OWNER.hash) },
      { slot: 1n as never, txIndex: core.TxIndex(2), certIndex: core.CertIndex(3) },
    )
      .toAddress()
      .toBech32();
    await expect(createCampaign(ctx, { ...args, owner: pointer })).rejects.toThrow(/pointer/);
    // The shortest window those Settings allow is fine.
    await expect(createCampaign(ctx, { ...args, window: 1 })).resolves.toBeDefined();
  });

  it("tops up, posts an epoch, claims a batch, vetoes, reclaims and closes", async () => {
    const { campaignId: id, campaign } = await newCampaign();

    // Top up: the budget grows by the amount; the fee is paid on it, and
    // answers for the campaign input.
    const topped = await topUp(ctx, { settings, campaign, amount: 500_000n });
    const afterTopUp = readCampaign(outputLabelled(topped, "campaign"), engine);
    expect(afterTopUp.datum.budget).toBe(1_500_000n);
    expect(afterTopUp.utxo.value[REWARD_UNIT]).toBe(1_500_000n);
    expect(outputLabelled(topped, "fee").value[REWARD_UNIT]).toBe(5_000n);
    expect(outputLabelled(topped, "fee").datum).toEqual(feeTag(campaign.utxo));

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
      // Vesting ends a day in, long before the deadline: recovery waits for
      // the deadline, plus the grace.
      recoveryTime: NOW + 30 * DAY + DAY,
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

    // The guardian vetoes shard 1 inside the window: its token burns, and
    // everything it held goes back to the owner, tagged with the shard.
    const vetoed = await veto(ctx, { shards: shard1!, now: NOW + MINUTE, by: "guardian", settings });
    expect(vetoed.signers.keyHashes).toContain(GUARDIAN.hash);
    const refund = outputLabelled(vetoed, "refund-0");
    expect(refund.address).toBe(ownerAddress);
    expect(tagOf(refund)).toEqual(refOf(shard1!.utxo));
    expect(refund.value[REWARD_UNIT]).toBe(9_000n);
    expect(refund.value.lovelace).toBe(shard1!.utxo.value.lovelace);
    expect(refund.script).toBeUndefined();
    expect(vetoed.validity!.until!).toBeLessThanOrEqual(shard1!.datum.claimableAt);
    // ...but not once claims are open.
    await expect(veto(ctx, { shards: shard1!, now: shard1!.datum.claimableAt })).rejects.toThrow(/window has closed/);

    // Reclaim: only after the deadline, then everything left goes to the owner.
    await expect(reclaim(ctx, { shards: cont, now: NOW + 29 * DAY })).rejects.toThrow(/deadline/);
    const reclaimed = await reclaim(ctx, { shards: cont, now: NOW + 30 * DAY });
    expect(outputLabelled(reclaimed, "refund-0").value[REWARD_UNIT]).toBe(2_000n);
    expect(tagOf(outputLabelled(reclaimed, "refund-0"))).toEqual(refOf(cont.utxo));
    expect(reclaimed.validity!.from!).toBeGreaterThanOrEqual(NOW + 30 * DAY);

    // Close: the NFT burns, and the owner gets everything the campaign held,
    // tagged with the campaign.
    const closed = await close(ctx, { campaign: afterPost });
    const payout = outputLabelled(closed, "payout");
    expect(payout.address).toBe(ownerAddress);
    expect(tagOf(payout)).toEqual(refOf(afterPost.utxo));
    expect(payout.value[REWARD_UNIT]).toBe(1_500_000n - epoch.total);
    expect(payout.value.lovelace).toBe(afterPost.utxo.value.lovelace);
    expect(payout.value[engine.hash + nftName(id)]).toBeUndefined();
    expect(closed.signers.keyHashes).toContain(OWNER.hash);
  });

  it("vetoes or reclaims several shards of a campaign in one transaction, each refunded in full", async () => {
    const { campaignId: id, campaign } = await newCampaign();
    const epoch = epochOf(id, 0);
    const posted = await postEpoch(ctx, { settings, campaign, shards: shardSpecs(epoch), now: NOW });
    const both = shardsOf(posted.built, 2);

    // The guardian vetoes the whole epoch at once: two refunds, two tokens burned.
    const vetoed = await veto(ctx, { shards: both, now: NOW + MINUTE, by: "guardian", settings });
    expect(vetoed.redeemers.filter((r) => r.tag === "SPEND")).toHaveLength(2);
    both.forEach((shard, i) => {
      const refund = outputLabelled(vetoed, `refund-${i}`);
      expect(tagOf(refund)).toEqual(refOf(shard.utxo));
      expect(refund.value[REWARD_UNIT]).toBe(shard.datum.remaining);
      expect(refund.value.lovelace).toBe(shard.utxo.value.lovelace);
    });

    // After the deadline anyone reclaims both together.
    const reclaimed = await reclaim(ctx, { shards: both, now: NOW + 30 * DAY });
    expect(reclaimed.outputs.filter((o) => o.label?.startsWith("refund-")).map(tagOf)).toEqual(
      both.map((s) => refOf(s.utxo)),
    );

    // Shards of two campaigns never share a refund transaction. (The other
    // campaign needs its own seed, so its own id.)
    const other = await createCampaign(ctx, {
      settings,
      owner: ownerAddress,
      operator: OPERATOR,
      reward: REWARD,
      terms: TERMS,
      budget: 1_000_000n,
      window: 10 * MINUTE,
      vestDuration: DAY,
      recoveryGrace: DAY,
      claimDeadline: NOW + 30 * DAY,
      now: NOW,
      seed: utxo(ownerAddress, { lovelace: 5_000_000n }),
    });
    expect(other.campaignId).not.toBe(id);
    const otherCampaign = readCampaign(outputLabelled(other.built, "campaign"), engine);
    const [stranger] = shardsOf(
      (await postEpoch(ctx, { settings, campaign: otherCampaign, shards: shardSpecs(epochOf(other.campaignId, 0)), now: NOW }))
        .built,
      1,
    );
    await expect(reclaim(ctx, { shards: [both[0]!, stranger!], now: NOW + 30 * DAY })).rejects.toThrow(
      /one campaign/,
    );
    await expect(reclaim(ctx, { shards: [both[0]!, both[0]!], now: NOW + 30 * DAY })).rejects.toThrow(/twice/);
  });

  it("writes the recovery time the validator demands, whichever ends last", async () => {
    // Vesting that ends after the claim deadline: recovery waits for it.
    const created = await createCampaign(ctx, {
      settings,
      owner: ownerAddress,
      operator: OPERATOR,
      reward: REWARD,
      terms: TERMS,
      budget: 1_000_000n,
      window: 10 * MINUTE,
      vestDuration: 60 * DAY,
      recoveryGrace: DAY,
      claimDeadline: NOW + 30 * DAY,
      now: NOW,
    });
    const campaign = readCampaign(outputLabelled(created.built, "campaign"), engine);
    const posted = await postEpoch(ctx, { settings, campaign, shards: shardSpecs(epochOf(campaign.datum.id, 0)), now: NOW });
    const [shard] = shardsOf(posted.built, 1);
    expect(shard!.datum.vestEnd).toBe(posted.claimableAt + 60 * DAY);
    expect(shard!.datum.recoveryTime).toBe(shard!.datum.vestEnd + DAY);
  });

  it("refuses a claim paid for from a script address", async () => {
    const { campaignId: id, campaign } = await newCampaign();
    const epoch = epochOf(id, 0);
    const posted = await postEpoch(ctx, { settings, campaign, shards: shardSpecs(epoch), now: NOW });
    const [shard] = shardsOf(posted.built, 1);
    const wallet = enterprise({ kind: "script", hash: "5a".repeat(28) });
    const scriptPayer = { ...ctx, payer: { changeAddress: wallet, utxos: [utxo(wallet, { lovelace: 100_000_000n })] } };
    await expect(
      claim(scriptPayer, { claims: [{ shard: shard!, items: [claimItem(epoch.shards[0]!.leaves[0]!)] }], now: posted.claimableAt }),
    ).rejects.toThrow(/key address/);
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
    await expect(veto(ctx, { shards: late, now: shard0!.datum.claimableAt + MINUTE })).rejects.toMatchObject(REJECTED);

    // A reclaim before the deadline.
    const soon = { utxo: shard0!.utxo, datum: { ...shard0!.datum, claimDeadline: NOW } };
    await expect(reclaim(ctx, { shards: soon, now: NOW })).rejects.toMatchObject(REJECTED);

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

  it("takes a shard read or as a plain UTxO", async () => {
    const { campaignId: id, campaign } = await newCampaign();
    const posted = await postEpoch(ctx, { settings, campaign, shards: shardSpecs(epochOf(id, 0)), now: NOW });
    const [shard] = shardsOf(posted.built, 1);
    expect(asShard(shard!, engine)).toBe(shard);
    expect(asShard(shard!.utxo, engine)).toEqual(shard);
    expect(() => asShard(campaign.utxo, engine)).toThrow(/Not a shard/);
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
      terms: TERMS,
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

  // --- Bounties ---------------------------------------------------------------

  const ADA_OF = (n: number) => BigInt(Math.round(n * 1_000_000));
  const OPERATOR_WALLET = enterprise(key("0f"));
  /** Someone else's wallet, so that what a claim earns shows as its own change. */
  const operatorCtx = () => ({
    ...ctx,
    payer: {
      changeAddress: OPERATOR_WALLET,
      utxos: [utxo(OPERATOR_WALLET, { lovelace: 500_000_000n }), utxo(OPERATOR_WALLET, { lovelace: 50_000_000n })],
    },
  });
  /** What a built transaction changes in a wallet's lovelace. */
  const delta = (built: BuiltTx, address: string) =>
    built.outputs.filter((o) => o.address === address).reduce((acc, o) => acc + (o.value.lovelace ?? 0n), 0n) -
    built.inputs.filter((i) => i.address === address).reduce((acc, i) => acc + (i.value.lovelace ?? 0n), 0n);

  /** A campaign with a bounty of 8 ada for two leaves, and an epoch of five leaves in one shard. */
  async function bountyCampaign(reward: typeof REWARD, budget: bigint, amount: (i: number) => bigint, minReward = 0n) {
    const created = await createCampaign(ctx, {
      settings,
      owner: ownerAddress,
      operator: OPERATOR,
      reward,
      terms: TERMS,
      budget,
      window: 10 * MINUTE,
      vestDuration: DAY,
      recoveryGrace: DAY,
      claimDeadline: NOW + 30 * DAY,
      now: NOW,
      bounty: { amount: ADA_OF(8), batch: 2, budget: ADA_OF(20), allowLow: true },
      minReward,
    });
    const campaign = readCampaign(outputLabelled(created.built, "campaign"), engine);
    const epoch = buildEpoch({
      campaign: created.campaignId,
      epoch: 0,
      allocations: [ALICE, BOB, CAROL, DAVE, ERIN].map((beneficiary, i) => ({ beneficiary, amount: amount(i) })),
    });
    return { built: created.built, campaign, epoch };
  }

  it.each([
    { name: "a token", reward: REWARD, budget: 1_000_000n, amount: (i: number) => BigInt(1_000 * (i + 1)), unit: REWARD_UNIT },
    { name: "ada", reward: ADA, budget: 50_000_000n, amount: (i: number) => BigInt(1_000_000 * (i + 1)), unit: "lovelace" },
  ])("pays bounties beside $name as the reward, from creation to close", async ({ reward, budget, amount, unit }) => {
    const isAda = unit === "lovelace";
    const { built, campaign, epoch } = await bountyCampaign(reward, budget, amount);
    expect(campaign.datum).toMatchObject({ budget, bounty: ADA_OF(8), bountyBatch: 2, bountyBudget: ADA_OF(20) });
    // Both budgets are there, and the output's min-ada on top of them.
    const tracked = (isAda ? budget : 0n) + ADA_OF(20);
    const deposit = campaign.utxo.value.lovelace! - tracked;
    expect(deposit).toBeGreaterThan(1_000_000n);
    // The fee is 1% of the budget, and nothing for the bounties.
    const fee = outputLabelled(built, "fee");
    if (isAda) expect(fee.value.lovelace).toBeLessThan(2_000_000n);
    else expect(fee.value[unit]).toBe(budget / 100n);

    // Five leaves in batches of two need three bounties, 24 ada: 20 is too little.
    await expect(postEpoch(ctx, { settings, campaign, shards: shardSpecs(epoch), now: NOW })).rejects.toThrow(
      /need 24000000 lovelace for bounties, the bounty budget holds 20000000/,
    );
    // Topping up the bounties alone owes no fee and leaves the budget as it was.
    const topped = await topUp(ctx, { settings, campaign, amount: 0n, bountyAmount: ADA_OF(10) });
    expect(topped.outputs.some((o) => o.label === "fee")).toBe(false);
    const afterTopUp = readCampaign(outputLabelled(topped, "campaign"), engine);
    expect(afterTopUp.datum).toMatchObject({ budget, bountyBudget: ADA_OF(30) });
    expect(afterTopUp.utxo.value.lovelace! - campaign.utxo.value.lovelace!).toBe(ADA_OF(10));
    // Both at once: the fee is on the reward alone.
    const both = await topUp(ctx, { settings, campaign, amount: 100_000n, bountyAmount: 1n });
    expect(readCampaign(outputLabelled(both, "campaign"), engine).datum).toMatchObject({
      budget: budget + 100_000n,
      bountyBudget: ADA_OF(20) + 1n,
    });
    if (!isAda) expect(outputLabelled(both, "fee").value[unit]).toBe(1_000n);

    const posted = await postEpoch(ctx, { settings, campaign: afterTopUp, shards: shardSpecs(epoch), now: NOW });
    const afterPost = readCampaign(outputLabelled(posted.built, "campaign"), engine);
    expect(afterPost.datum).toMatchObject({ budget: budget - epoch.total, bountyBudget: ADA_OF(6) });
    expect(afterPost.utxo.value.lovelace).toBe((isAda ? budget - epoch.total : 0n) + ADA_OF(6) + deposit);
    const [shard] = shardsOf(posted.built, 1);
    expect(shard!.datum).toMatchObject({ bounty: ADA_OF(8), bountyBatch: 2, bountyLeft: ADA_OF(24) });
    const shardDeposit = shard!.utxo.value.lovelace! - (isAda ? epoch.total : 0n) - ADA_OF(24);
    expect(shardDeposit).toBeGreaterThan(1_000_000n);

    // A veto returns the bounties with the rest.
    const vetoed = await veto(ctx, { shards: shard!, now: NOW + MINUTE });
    expect(outputLabelled(vetoed, "refund-0").value.lovelace).toBe(shard!.utxo.value.lovelace);

    const now = posted.claimableAt;
    const items = epoch.shards[0]!.leaves.map(claimItem);
    const pay = async (from: ShardUtxo, some: typeof items, declineBounty?: boolean) => {
      const claims = [{ shard: from, items: some }];
      const tx = await claim(operatorCtx(), { claims, now, ...(declineBounty && { declineBounty }) });
      const earnings = claimEarnings(tx, claims);
      // The estimate is exactly what the operator's wallet gains or loses.
      expect(delta(tx, OPERATOR_WALLET)).toBe(earnings.net);
      expect(earnings.net).toBe(earnings.bounty - earnings.fee - earnings.vestingAda);
      return { earnings, after: readShard(outputLabelled(tx, "continuation-0"), engine) };
    };

    // One leaf of five is no batch: it is paid, and earns nothing.
    const single = await pay(shard!, items.slice(0, 1));
    expect(single.earnings.bounty).toBe(0n);
    expect(single.after.datum.bountyLeft).toBe(ADA_OF(24));
    // Two leaves are a batch.
    const full = await pay(single.after, items.slice(1, 3));
    expect(full.earnings.bounty).toBe(ADA_OF(8));
    expect(full.after.datum.bountyLeft).toBe(ADA_OF(16));
    // A bounty declined stays in the shard, and is not offered again.
    const declined = await pay(single.after, items.slice(1, 3), true);
    expect(declined.earnings.bounty).toBe(0n);
    expect(declined.after.datum.bountyLeft).toBe(ADA_OF(16));
    expect(declined.after.utxo.value.lovelace! - full.after.utxo.value.lovelace!).toBe(ADA_OF(8));
    // Two more, then nothing is left; or one, and then one that finishes the shard.
    const third = await pay(full.after, items.slice(3, 4));
    expect(third.earnings.bounty).toBe(0n);
    const last = await pay(third.after, items.slice(4));
    expect(last.earnings.bounty).toBe(ADA_OF(8));
    expect(last.after.datum).toMatchObject({ remaining: 0n, bountyLeft: ADA_OF(8) });
    // The unearned bounty goes back to the funder at the reclaim.
    const reclaimed = await reclaim(ctx, { shards: last.after, now: NOW + 30 * DAY });
    expect(outputLabelled(reclaimed, "refund-0").value.lovelace).toBe(ADA_OF(8) + shardDeposit);
    // And closing returns the bounty budget.
    const closed = await close(ctx, { campaign: afterPost });
    expect(outputLabelled(closed, "payout").value.lovelace).toBe(afterPost.utxo.value.lovelace);
  });

  it("lets the validator refuse a bounty that was not earned", async () => {
    const { campaign, epoch } = await bountyCampaign(REWARD, 1_000_000n, (i) => BigInt(i + 1));
    const funded = readCampaign(
      outputLabelled(await topUp(ctx, { settings, campaign, amount: 0n, bountyAmount: ADA_OF(4) }), "campaign"),
      engine,
    );
    const posted = await postEpoch(ctx, { settings, campaign: funded, shards: shardSpecs(epoch), now: NOW });
    const [shard] = shardsOf(posted.built, 1);
    // The builder is told that one leaf is a batch, so it takes a bounty for one.
    const forged = { utxo: shard!.utxo, datum: { ...shard!.datum, bountyBatch: 1 } };
    await expect(
      claim(operatorCtx(), {
        claims: [{ shard: forged, items: [claimItem(epoch.shards[0]!.leaves[0]!)] }],
        now: posted.claimableAt,
      }),
    ).rejects.toMatchObject(REJECTED);
  });

  it("judges each shard of a claim on its own leaves", async () => {
    const created = await bountyCampaign(REWARD, 1_000_000n, (i) => BigInt(i + 1));
    // Shards of 3 and 2 leaves: 2 + 1 bounties.
    const epoch = epochOf(created.campaign.datum.id, 0);
    const funded = readCampaign(
      outputLabelled(
        await topUp(ctx, { settings, campaign: created.campaign, amount: 0n, bountyAmount: ADA_OF(4) }),
        "campaign",
      ),
      engine,
    );
    const posted = await postEpoch(ctx, { settings, campaign: funded, shards: shardSpecs(epoch), now: NOW });
    const shards = shardsOf(posted.built, 2);
    const claims = (counts: number[]) =>
      shards.map((shard, i) => ({ shard, items: epoch.shards[i]!.leaves.slice(0, counts[i]).map(claimItem) }));
    const earned = async (counts: number[]) =>
      claimEarnings(await claim(operatorCtx(), { claims: claims(counts), now: posted.claimableAt }), claims(counts)).bounty;
    // One leaf of each: two leaves in all, and no batch of either.
    expect(await earned([1, 1])).toBe(0n);
    expect(await earned([2, 1])).toBe(ADA_OF(8));
    expect(await earned([2, 2])).toBe(ADA_OF(16));
  });

  const quoteTerms = (reward: typeof REWARD): QuoteTerms => ({
    id: "1d".repeat(28),
    owner: addressFromBech32(ownerAddress),
    rewardPolicy: reward.policyId,
    rewardName: reward.assetName,
    window: 60 * MINUTE,
    vestDuration: 30 * DAY,
    recoveryGrace: 30 * DAY,
    claimDeadline: NOW + 90 * DAY,
  });

  it("prices a full batch: the fee, the ada an operator adds, and the bounty that nets 5 ada", async () => {
    const token = (await quoteClaim(ctx, quoteTerms(REWARD), 16))!;
    // Every vesting output of a token needs its minimum ada.
    expect(token.vestingAda).toBeGreaterThan(16n * 1_500_000n);
    const required = TARGET_NET + token.fee + token.vestingAda;
    expect(token.required).toBeGreaterThanOrEqual(required);
    expect(token.required - required).toBeLessThan(100_000n);
    expect(token.required % 100_000n).toBe(0n);
    expect(token.size).toBeLessThan(DEFAULT_PROTOCOL_PARAMETERS.maxTxSize);

    // An ada reward of at least the minimum ada needs none; a smaller one needs the difference.
    const covered = (await quoteClaim(ctx, quoteTerms(ADA), 16, 2_000_000n))!;
    expect(covered.vestingAda).toBe(0n);
    const small = (await quoteClaim(ctx, quoteTerms(ADA), 16, 1_000_000n))!;
    const dust = (await quoteClaim(ctx, quoteTerms(ADA), 16))!;
    expect(dust.vestingAda - small.vestingAda).toBeGreaterThan(15n * 1_000_000n);
    expect(covered.required).toBeLessThan(small.required);
    expect(small.required).toBeLessThan(dust.required);
  }, 60_000);

  it("finds the largest batch, and refuses to create a campaign with a larger one or with too low a bounty", async () => {
    const most = await largestBatch(ctx, quoteTerms(REWARD), 0n, 32);
    expect(most).toBeGreaterThanOrEqual(16);
    expect(await quoteClaim(ctx, quoteTerms(REWARD), most + 1)).toBeUndefined();

    const { id: _, ...terms } = quoteTerms(REWARD);
    const create = (bounty: { amount: bigint; batch: number; budget: bigint; allowLow?: boolean }) =>
      createCampaign(ctx, {
        ...terms,
        budget: 1_000_000n,
        settings,
        owner: ownerAddress,
        operator: OPERATOR,
        reward: REWARD,
        terms: TERMS,
        now: NOW,
        bounty,
      });
    // Too large a batch is refused whatever the bounty, override or not.
    await expect(create({ amount: ADA_OF(500), batch: most + 1, budget: 0n, allowLow: true })).rejects.toThrow(
      new RegExp(`does not fit in one transaction: at most ${most} leaves`),
    );
    await expect(create({ amount: ADA_OF(500), batch: 1_000_000, budget: 0n })).rejects.toThrow(/does not fit/);

    const { required } = (await quoteClaim(ctx, quoteTerms(REWARD), 4))!;
    await expect(create({ amount: required - 100_000n, batch: 4, budget: 0n })).rejects.toThrow(
      /leaves an operator less than 5 ada per batch of 4/,
    );
    await expect(create({ amount: required, batch: 4, budget: ADA_OF(100) })).resolves.toBeDefined();
    await expect(create({ amount: 1n, batch: 4, budget: 0n, allowLow: true })).resolves.toBeDefined();
    // A bounty of 0 is no bounty, and money set aside for it would sit idle.
    await expect(create({ amount: 0n, batch: 1, budget: 0n })).resolves.toBeDefined();
    await expect(create({ amount: 0n, batch: 1, budget: 1n })).rejects.toThrow(/sit idle/);
    await expect(create({ amount: 1n, batch: 0, budget: 0n })).rejects.toThrow(/at least 1/);
  }, 120_000);

  it("refuses a bounty top-up where there is no bounty, and an empty or negative one", async () => {
    const { campaign } = await newCampaign();
    await expect(topUp(ctx, { settings, campaign, amount: 0n, bountyAmount: 1n })).rejects.toThrow(/pays no bounty/);
    await expect(topUp(ctx, { settings, campaign, amount: 0n })).rejects.toThrow(/positive/);
    await expect(topUp(ctx, { settings, campaign, amount: 5n, bountyAmount: -1n })).rejects.toThrow(/negative/);
  });

  it("refuses at creation what cannot be posted to or would lock funds for good", async () => {
    const args = {
      settings,
      owner: ownerAddress,
      operator: OPERATOR,
      reward: REWARD,
      terms: TERMS,
      budget: 1_000n,
      window: 60 * MINUTE,
      vestDuration: DAY,
      recoveryGrace: DAY,
      claimDeadline: NOW + DAY,
      now: NOW,
      ttlMs: MINUTE,
    };
    // Valid for a minute, then two windows of an hour: a millisecond more than that is enough.
    const least = NOW + MINUTE + 2 * 60 * MINUTE;
    await expect(createCampaign(ctx, { ...args, claimDeadline: least })).rejects.toThrow(/more than two windows/);
    await expect(createCampaign(ctx, { ...args, claimDeadline: least + 1 })).resolves.toBeDefined();
    const years = 3_650 * DAY;
    await expect(createCampaign(ctx, { ...args, window: 90 * DAY + 1, claimDeadline: NOW + years })).rejects.toThrow(/90 days/);
    await expect(createCampaign(ctx, { ...args, vestDuration: years + 1 })).rejects.toThrow(/vesting duration can be at most/);
    await expect(createCampaign(ctx, { ...args, recoveryGrace: years + 1 })).rejects.toThrow(/grace can be at most/);
    await expect(createCampaign(ctx, { ...args, claimDeadline: NOW + MINUTE + years + 1 })).rejects.toThrow(/days away/);
    // The validator agrees that every limit may be reached.
    await expect(
      createCampaign(ctx, {
        ...args,
        window: 90 * DAY,
        vestDuration: years,
        recoveryGrace: years,
        claimDeadline: NOW + MINUTE + years,
      }),
    ).resolves.toBeDefined();
    // The terms' minimum becomes the campaign's, and 1 when they set none.
    const minimum = async (minReward?: bigint) =>
      readCampaign(
        outputLabelled((await createCampaign(ctx, { ...args, ...(minReward !== undefined && { minReward }) })).built, "campaign"),
        engine,
      ).datum.minLeaf;
    expect(await minimum()).toBe(1n);
    expect(await minimum(0n)).toBe(1n);
    expect(await minimum(250n)).toBe(250n);
    await expect(createCampaign(ctx, { ...args, minReward: -1n })).rejects.toThrow(/minimum reward/);
  });

  it("posts only while a whole window is left to claim in, and no short shard before the last", async () => {
    const { campaign, epoch } = await bountyCampaign(REWARD, 1_000_000n, (i) => BigInt(i + 1));
    const funded = readCampaign(
      outputLabelled(await topUp(ctx, { settings, campaign, amount: 0n, bountyAmount: ADA_OF(100) }), "campaign"),
      engine,
    );
    const post = (maxLeaves: number, now = NOW) =>
      postEpoch(ctx, {
        settings,
        campaign: funded,
        shards: shardSpecs(
          buildEpoch({
            campaign: epoch.campaign,
            epoch: 0,
            maxLeaves,
            allocations: epoch.shards[0]!.leaves.map(({ beneficiary, amount }) => ({ beneficiary, amount })),
          }),
        ),
        now,
        ttlMs: MINUTE,
      });
    // Batches of two: shards of 2, 2 and 1 are fine, five of 1 are not.
    await expect(post(2)).resolves.toBeDefined();
    await expect(post(1)).rejects.toThrow(/Shard 0 has 1 leaves, fewer than the bounty's batch of 2/);
    // The window is ten minutes: claims must open ten minutes before the deadline at the latest.
    const last = NOW + 30 * DAY - 21 * MINUTE;
    await expect(post(2, last)).resolves.toBeDefined();
    await expect(post(2, last + 1_000)).rejects.toThrow(/too late to post/);
  });

  it("earns a bounty only with leaves that count, and pays the others all the same", async () => {
    // A minimum of 3 units: leaves of 1 and 2 do not count, 3, 4 and 5 do.
    const { campaign, epoch } = await bountyCampaign(REWARD, 1_000_000n, (i) => BigInt(i + 1), 3n);
    expect(campaign.datum.minLeaf).toBe(3n);
    const funded = readCampaign(
      outputLabelled(await topUp(ctx, { settings, campaign, amount: 0n, bountyAmount: ADA_OF(4) }), "campaign"),
      engine,
    );
    const posted = await postEpoch(ctx, { settings, campaign: funded, shards: shardSpecs(epoch), now: NOW });
    const [shard] = shardsOf(posted.built, 1);
    expect(shard!.datum.minLeaf).toBe(3n);
    const items = epoch.shards[0]!.leaves.map(claimItem);
    const pay = async (from: ShardUtxo, at: number[]) => {
      const claims = [{ shard: from, items: at.map((i) => items[i]!) }];
      const tx = await claim(operatorCtx(), { claims, now: posted.claimableAt });
      return { bounty: claimEarnings(tx, claims).bounty, after: readShard(outputLabelled(tx, "continuation-0"), engine) };
    };
    // Two leaves, of which one counts: no batch. Two that count, with a small one beside them: a batch.
    expect((await pay(shard!, [0, 2])).bounty).toBe(0n);
    const batch = await pay(shard!, [0, 2, 3]);
    expect(batch.bounty).toBe(ADA_OF(8));
    // The finish earns a bounty with a leaf that counts, and none with small ones alone.
    expect((await pay(batch.after, [1, 4])).bounty).toBe(ADA_OF(8));
    const single = await pay(batch.after, [4]);
    expect(single.bounty).toBe(0n);
    const dust = await pay(single.after, [1]);
    expect(dust.bounty).toBe(0n);
    expect(dust.after.datum).toMatchObject({ remaining: 0n, bountyLeft: ADA_OF(16) });
  });
});
