import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, TxBuilder, YaciProvider } from "@meshsdk/core";
import { claimParts, vestingDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { withDeadlines } from "./deadline.js";
import { readShard } from "./engine/builders.js";
import {
  addressFromBech32,
  addressToBech32,
  claimVestingDatum,
  claimVestingDatumToData,
  type Credential,
  fromCbor,
  outRefFromData,
  paymentCredentialOf,
  toCbor,
} from "./engine/data.js";
import { CampaignEngine } from "./engine/engine.js";
import { buildEpoch, claimItem } from "./engine/rewards.js";
import { hasBundledBlueprint } from "./engine/script.js";
import { termsHash, termsToJson } from "./engine/terms.js";
import { readVestingPosition } from "./engine/vesting.js";
import { keeperRound } from "./keeper.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end integration test against a real local devnet (Yaci DevKit):
// launch Settings, publish the engine as a reference script, create a
// campaign, post an epoch of three shards with a short window, veto two of
// them in one transaction, claim a batch from the third, withdraw part of a
// vesting reward through the library's vesting contract, fail to claim a leaf
// twice, let the keeper pay out a second epoch in full, reclaim what is left
// after the deadline, and close the campaign. It is gated so it runs ONLY
// when a devnet is available and the on-chain blueprint has been built:
//
//   • INDEXER_URL — written to ../.env by `just -f devnet/Justfile dev`, or
//     exported by the devnet component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package. It takes about four minutes: it waits for
// the challenge window and then for the claim deadline.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set).
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Campaign engine on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint — build the on-chain component first.");
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sign a built transaction with its payer and submit it. Returns the tx hash. */
async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/**
 * Poll `fn` until `ok(result)`, for at most `timeoutMs`. A read that fails
 * counts as "not yet"; if time runs out, the last failure is what is thrown.
 */
async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 90_000, everyMs = 1000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let failure: unknown = new Error("timed out waiting for the devnet to reach the expected state");
    try {
      const value = await fn();
      if (ok(value)) return value;
    } catch (err) {
      failure = err;
    }
    if (Date.now() >= deadline) throw failure;
    await wait(everyMs);
  }
}

/** A made-up key credential: beneficiaries only receive, they never sign here. */
const beneficiary = (byte: string): Credential => ({ kind: "key", hash: byte.repeat(28) });

(canRun ? describe : describe.skip)("Campaign engine on a Yaci devnet", () => {
  it("creates, posts, vetoes, claims once per leaf, withdraws, keeps a second epoch paid, and reclaims", async () => {
    // Mesh sets no timeout on its requests, and a devnet under load now and
    // then leaves one unanswered. With a deadline on each, a read is asked
    // again and anything else fails at once, by name, instead of hanging.
    const provider = withDeadlines(new YaciProvider(indexerUrl, adminUrl));

    // A fresh throwaway wallet funded from the faucet: it is the funder, the
    // operator, the guardian and the relayer. (Yaci's topup amount is in ADA.)
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    // One top-up at a time: the faucet can refuse one sent while the last is
    // still settling ("Topup failed"), so each is retried a few times, and the
    // next waits until the address shows the UTxO this one made. A top-up the
    // faucet did not answer may have landed all the same, so the address is
    // read before another is sent.
    const utxoCount = async () => (await provider.fetchAddressUTxOs(address)).length;
    const topUp = async (ada: string) => {
      const before = await poll(utxoCount, () => true);
      for (let attempt = 1; ; attempt++) {
        try {
          await provider.addressTopup(address, ada);
          break;
        } catch (err) {
          if ((await utxoCount().catch(() => before)) > before) break;
          if (attempt >= 5) throw err;
          await wait(2000);
        }
      }
      await poll(utxoCount, (count) => count > before);
    };
    await topUp("10"); // collateral
    await topUp("10000");
    await topUp("10000");

    const network = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: words },
      provider,
    );

    // Settings: a 1% deposit fee to this wallet, this wallet's key as guardian,
    // and a one-second minimum window so the test can use a short one.
    const params = {
      paused: false,
      feeBps: 100,
      feeAddress: addressFromBech32(address),
      guardian: paymentCredentialOf(address),
      minWindow: 1_000,
    };
    const launch = await launchSettings({ provider, wallet, network, params, applyDelay: 0 });
    await waitForTx(provider, await signAndSubmit(launch.built), address);
    const settings = new ProtocolSettings({ provider, wallet, network, deployment: launch.deployment });
    expect(await settings.read()).toEqual({ params, pending: null });

    // Publish the engine script once; every later transaction reads it.
    const plain = new CampaignEngine({ provider, network, wallet, settings: settings.ref });
    const deployed = await plain.deployReferenceScript();
    await waitForTx(provider, await signAndSubmit(deployed.built), address);
    const engine = new CampaignEngine({
      provider,
      network,
      wallet,
      settings: settings.ref,
      referenceScript: deployed.outRef,
    });

    // Create: 100 ADA of budget, a 20 s window, rewards that vest over ten
    // minutes, and a deadline three minutes out.
    const window = 20_000;
    const start = await chainTime(provider);
    const claimDeadline = start + 180_000;
    // The campaign commits to its terms by hash.
    const terms = termsHash(
      termsToJson({
        version: 1,
        name: "Devnet test",
        asset: `${"ab".repeat(28)}.44454d4f`,
        exclude: [],
        weight: "balance-time",
      }),
    );
    const created = await engine.createCampaign({
      owner: address,
      operator: paymentCredentialOf(address),
      reward: { policyId: "", assetName: "" },
      terms,
      budget: 100_000_000n,
      window,
      vestDuration: 600_000,
      recoveryGrace: 60_000,
      claimDeadline,
      ttlMs: 30_000,
    });
    await waitForTx(provider, await signAndSubmit(created.built), address);
    const id = created.campaignId;
    const fee = created.built.outputs.find((o) => o.label === "fee");
    expect(fee?.value.lovelace).toBeGreaterThanOrEqual(1_000_000n);
    expect((await engine.requireCampaign(id)).datum).toMatchObject({ budget: 100_000_000n, nextEpoch: 0, terms });

    // Post epoch 0: seven rewards over three shards (3 + 3 + 1 leaves). The
    // first reward is this wallet's own, so it can withdraw from vesting below.
    const me = paymentCredentialOf(address);
    const epoch = buildEpoch({
      campaign: id,
      epoch: 0,
      maxLeaves: 3,
      allocations: [me, ...["b2", "c3", "d4", "e5", "f6", "a7"].map(beneficiary)].map((to, i) => ({
        beneficiary: to,
        amount: BigInt((i + 2) * 1_000_000),
      })),
    });
    const posted = await engine.postEpoch(id, epoch, { ttlMs: 30_000 });
    const postTx = await signAndSubmit(posted.built);
    await waitForTx(provider, postTx, address);
    await waitForTx(provider, postTx, engine.engine.address);
    expect(posted.claimableAt).toBe(posted.built.validity!.until! + window);
    const [shard0, shard1, shard2] = await engine.shards(id, 0);
    expect(shard0!.datum).toMatchObject({
      shard: 0,
      root: epoch.shards[0]!.root,
      claimableAt: posted.claimableAt,
      // Recovery waits for whichever ends last, vesting or the claim deadline.
      recoveryTime: Math.max(shard0!.datum.vestEnd, claimDeadline) + 60_000,
    });
    expect((await engine.requireCampaign(id)).datum).toMatchObject({
      budget: 100_000_000n - epoch.total,
      nextEpoch: 1,
    });

    // Veto shards 1 and 2 together inside their window: both tokens burn, and
    // each shard's funds go home in a refund tagged with that shard.
    expect(await chainTime(provider)).toBeLessThan(shard1!.datum.claimableAt);
    const vetoed = await engine.veto([shard1!, shard2!]);
    await waitForTx(provider, await signAndSubmit(vetoed), address);
    expect((await engine.shards(id, 0)).map((s) => s.datum.shard)).toEqual([0]);
    const refunds = (await provider.fetchUTxOs(vetoed.txHash)).filter((u) => u.output.plutusData !== undefined);
    expect(refunds.map((u) => outRefFromData(fromCbor(u.output.plutusData!))).sort((a, b) => a.outputIndex - b.outputIndex)).toEqual(
      [shard1!, shard2!].map((s) => ({ txHash: s.utxo.txHash, outputIndex: s.utxo.outputIndex })),
    );

    // Post epoch 1 for the keeper: three rewards over two shards (2 + 1
    // leaves). A round inside the window claims nothing, and says when each
    // shard opens.
    const epoch1 = buildEpoch({
      campaign: id,
      epoch: 1,
      maxLeaves: 2,
      allocations: ["1a", "2b", "3c"].map((byte, i) => ({
        beneficiary: beneficiary(byte),
        amount: BigInt((i + 2) * 1_000_000),
      })),
    });
    const posted1 = await engine.postEpoch(id, epoch1, { ttlMs: 30_000 });
    const post1Tx = await signAndSubmit(posted1.built);
    await waitForTx(provider, post1Tx, address);
    await waitForTx(provider, post1Tx, engine.engine.address);
    const pending = await engine.shards(id, 1);
    expect(pending.map((s) => s.datum.root)).toEqual(epoch1.shards.map((s) => s.root));
    const keeperFiles = [{ path: "epoch-1.json", epoch: epoch1 }];
    const keeper = {
      engine,
      // One leaf per transaction, so shard 0 is claimed from twice in a row.
      batch: 1,
      submit: async (built: BuiltTx) => {
        const txHash = await signAndSubmit(built);
        await waitForTx(provider, txHash, address);
        await waitForTx(provider, txHash, engine.engine.address);
        return txHash;
      },
    };
    const settled = { path: "epoch-1.json", open: [], waiting: [], mismatched: [], absent: [], errors: [] };
    expect(await keeperRound(keeperFiles, keeper)).toEqual({
      claims: [],
      files: [
        {
          ...settled,
          waiting: [
            { shard: 0, claimableAt: posted1.claimableAt, leaves: 2 },
            { shard: 1, claimableAt: posted1.claimableAt, leaves: 1 },
          ],
        },
      ],
    });

    // Once claims open, claim a batch of two leaves of shard 0.
    await waitUntil(provider, posted.claimableAt);
    const [open] = await engine.claimable(epoch);
    expect(open!.items.map((i) => i.index)).toEqual([0, 1, 2]);
    const batch = open!.items.slice(0, 2);
    const claimed = await engine.claim([{ shard: open!.shard, items: batch }]);
    const claimTx = await signAndSubmit(claimed);
    await waitForTx(provider, claimTx, address);
    await waitForTx(provider, claimTx, engine.engine.address);
    // One vesting output per leaf, in claim order, each with the exact datum.
    const vestingAddress = addressToBech32(
      { payment: { kind: "script", hash: engine.engine.params.vestingHash }, stake: null },
      0,
    );
    const vesting = (await provider.fetchUTxOs(claimTx))
      .filter((u) => u.output.address === vestingAddress)
      .sort((a, b) => a.input.outputIndex - b.input.outputIndex);
    expect(vesting.map((u) => fromCbor(u.output.plutusData!))).toEqual(
      batch.map((item) => fromCbor(toCbor(claimVestingDatumToData(open!.shard.datum, item)))),
    );
    const [after] = await engine.shards(id, 0);
    expect(after!.datum.remaining).toBe(epoch.shards[0]!.total - batch[0]!.amount - batch[1]!.amount);

    // The first reward is this wallet's. Early in the schedule it withdraws
    // what has vested so far with the library's own claim; the rest stays
    // locked under the same datum.
    const lock = claimVestingDatum(open!.shard.datum, batch[0]!);
    const builder = new TxBuilder({ network, provider });
    const validFrom = builder.timeAt(builder.slotAt(await chainTime(provider)));
    expect(validFrom).toBeGreaterThan(lock.startTime);
    expect(validFrom).toBeLessThan(lock.endTime);
    // The continuing output keeps its real min-ada, which its datum takes above
    // the library's default.
    const position = readVestingPosition(vesting[0]!, validFrom, (await builder.chain()).params);
    expect(position.datum).toEqual(lock);
    const withdrawn = await builder.build(
      claimParts({ vestingUtxo: vesting[0]!, datum: lock, validFrom, minUtxoLovelace: position.minLovelace }),
      { payer: wallet },
    );
    const withdrawTx = await signAndSubmit(withdrawn);
    await waitForTx(provider, withdrawTx, address);
    const stillVesting = (await provider.fetchUTxOs(withdrawTx)).filter(
      (u) => u.output.address === vestingAddress,
    );
    expect(stillVesting.map((u) => fromCbor(u.output.plutusData!))).toEqual([
      fromCbor(toCbor(vestingDatumToData(lock))),
    ]);
    const locked = BigInt(stillVesting[0]!.output.amount.find((a) => a.unit === "lovelace")!.quantity);
    expect(locked).toBeLessThan(batch[0]!.amount);
    expect(locked).toBeGreaterThan(0n);

    // The same leaf twice: refused off chain, and by the validator when forced.
    await expect(engine.claim([{ shard: after!, items: [batch[0]!] }])).rejects.toThrow(/already claimed/);
    const forged = readShard(after!.utxo, engine.engine);
    forged.datum = { ...forged.datum, claimed: "00", remaining: epoch.shards[0]!.total };
    await expect(engine.claim([{ shard: forged, items: [batch[0]!] }])).rejects.toMatchObject({
      code: "EVALUATION_FAILED",
    });

    // After the deadline anyone may return what is left to the funder.
    await expect(engine.reclaim(after!)).rejects.toThrow(/deadline/);

    // Meanwhile epoch 1 has opened. One keeper round pays every leaf of both
    // its shards, each into a vesting output for its own beneficiary, and
    // asks nothing of them; a second round finds nothing left to do.
    await waitUntil(provider, posted1.claimableAt);
    const round = await keeperRound(keeperFiles, keeper);
    expect(round.claims.map((c) => [c.epoch, c.shard, c.leaves])).toEqual([
      [1, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
    ]);
    expect(round.files).toEqual([settled]);
    const kept: unknown[] = [];
    for (const { txHash } of round.claims) {
      const outputs = (await provider.fetchUTxOs(txHash)).filter((u) => u.output.address === vestingAddress);
      expect(outputs).toHaveLength(1);
      kept.push(fromCbor(outputs[0]!.output.plutusData!));
    }
    expect(kept).toEqual(
      epoch1.shards.flatMap((shard, i) =>
        shard.leaves.map((leaf) => fromCbor(toCbor(claimVestingDatumToData(pending[i]!.datum, claimItem(leaf))))),
      ),
    );
    expect((await engine.shards(id, 1)).map((s) => [s.datum.remaining, s.datum.claimed])).toEqual([
      [0n, "c0"],
      [0n, "80"],
    ]);
    expect(await keeperRound(keeperFiles, keeper)).toEqual({ claims: [], files: [settled] });

    await waitUntil(provider, claimDeadline);
    const reclaimed = await engine.reclaim(after!);
    const reclaimTx = await signAndSubmit(reclaimed);
    await waitForTx(provider, reclaimTx, address);
    expect(await engine.shards(id, 0)).toEqual([]);
    const refund = reclaimed.outputs.find((o) => o.label === "refund-0")!;
    expect(refund.address).toBe(address);
    expect(refund.value.lovelace).toBeGreaterThanOrEqual(after!.datum.remaining);
    expect((await provider.fetchUTxOs(reclaimTx)).some((u) => u.input.outputIndex === refund.outputIndex)).toBe(
      true,
    );

    // Close: the NFT burns, the campaign is gone, and everything it held (the
    // unallocated budget and its deposit) is back at the funder's address,
    // tagged with the campaign.
    const last = await engine.requireCampaign(id);
    const closed = await engine.close(id);
    const closeTx = await signAndSubmit(closed);
    await waitForTx(provider, closeTx, address);
    expect(await engine.campaign(id)).toBeUndefined();
    const payoutIx = closed.outputs.find((o) => o.label === "payout")!.outputIndex;
    const payout = (await provider.fetchUTxOs(closeTx)).find((u) => u.input.outputIndex === payoutIx)!;
    expect(payout.output.address).toBe(address);
    const paid = BigInt(payout.output.amount.find((a) => a.unit === "lovelace")!.quantity);
    expect(paid).toBe(last.utxo.value.lovelace);
    expect(paid).toBeGreaterThan(last.datum.budget);
    expect(outRefFromData(fromCbor(payout.output.plutusData!))).toEqual({
      txHash: last.utxo.txHash,
      outputIndex: last.utxo.outputIndex,
    });
  }, 600_000);
});
