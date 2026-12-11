// Claiming many leaves: one transaction per batch of at most MAX_CLAIMS_PER_TX
// leaves of one shard, built, signed and submitted in turn. Every claim spends
// its shard's UTxO, so each batch reads the chain again, as the off-chain CLI
// does, and waits for the previous one to show before it is built.

import type { BuiltTx } from "@meshsdk/core";

import { batchCount, indexShards, type LeafRow, nextBatch } from "./claims";
import { buildClaim, type EngineContext, MAX_CLAIMS_PER_TX } from "./engine";
import { loadEngine } from "./engine-state";
import { RateLimitError } from "./rate-limit";
import { errorMessage, signSubmitAwait, type TxPhase } from "./tx";

export type ClaimProgress = {
  /** Leaves paid into vesting so far. */
  claimed: number;
  /** Leaves asked for. */
  total: number;
  /** The transaction in progress, from 1, and how many there should be in all. */
  batch: number;
  batches: number;
  phase: TxPhase;
  /** What is happening between transactions. */
  note?: string;
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const refOf = (u: { txHash: string; outputIndex: number }) => `${u.txHash}#${u.outputIndex}`;

/**
 * Wait until the provider shows the transaction's outputs at the engine address
 * and the wallet no longer lists the UTxOs it spent, so the next batch is built
 * from the chain as it now is. Gives up quietly after `timeoutMs`, and at once
 * when the provider's rate limit is reached.
 */
async function settle(ctx: EngineContext, built: BuiltTx, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const spent = new Set(built.inputs.map(refOf));
  while (Date.now() < deadline) {
    const utxos = await ctx.provider.fetchAddressUTxOs(ctx.deployment.engine.address).catch((error: unknown) => {
      if (error instanceof RateLimitError) throw error;
      return [];
    });
    const shown = utxos.some((u) => u.input.txHash === built.txHash);
    const stale = utxos.some((u) => spent.has(refOf(u.input)));
    if (shown && !stale) break;
    await wait(5_000);
  }
  while (Date.now() < deadline) {
    const mine = await ctx.wallet.getUtxos().catch(() => []);
    if (!mine.some((u) => spent.has(refOf(u.input)))) break;
    await wait(5_000);
  }
}

export type ClaimOutcome = {
  /** Leaves paid into vesting. */
  claimed: number;
  /** The transactions submitted, in order. */
  hashes: string[];
  /** Why it stopped early, if it did; what was claimed before stays claimed. */
  error?: string;
};

/**
 * Claim every row, batch by batch. Rows already claimed, or whose shard is no
 * longer on chain, are skipped. Stops at the first failure.
 */
export async function claimInBatches(
  ctx: EngineContext,
  rows: LeafRow[],
  onProgress: (progress: ClaimProgress) => void,
): Promise<ClaimOutcome> {
  const pending = new Map(rows.map((row) => [row.key, row]));
  const hashes: string[] = [];
  let claimed = 0;
  let batch = 0;
  let batches = batchCount(rows, MAX_CLAIMS_PER_TX);
  const report = (phase: TxPhase, note?: string) =>
    onProgress({ claimed, total: rows.length, batch, batches, phase, note });

  try {
    while (pending.size > 0) {
      batch += 1;
      batches = batch - 1 + batchCount([...pending.values()], MAX_CLAIMS_PER_TX);
      report({ step: "building" });
      const snapshot = await loadEngine(ctx.provider, ctx.deployment);
      const onChain = indexShards(snapshot.campaigns.flatMap((c) => c.shards));
      const { batch: next, done } = nextBatch([...pending.values()], onChain, MAX_CLAIMS_PER_TX);
      done.forEach((key) => pending.delete(key));
      if (!next) break;

      const built = await buildClaim(ctx, [{ shard: next.shard, items: next.items }]);
      const seen = await signSubmitAwait(built, ctx.wallet, (phase) => report(phase));
      next.keys.forEach((key) => pending.delete(key));
      claimed += next.keys.length;
      hashes.push(built.txHash);
      if (seen !== "confirmed") {
        return {
          claimed,
          hashes,
          error: `Transaction ${batch} was submitted but is not in a block yet. Once it is, claim the rest again.`,
        };
      }
      if (pending.size > 0) {
        report({ step: "confirmed", hash: built.txHash }, "Waiting for the chain and the wallet to show it…");
        await settle(ctx, built);
      }
    }
    return { claimed, hashes };
  } catch (error) {
    return { claimed, hashes, error: errorMessage(error) };
  }
}
