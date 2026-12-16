import {
  type BuiltTx,
  type NetworkInput,
  TxBuilder,
  type TxWallet,
  type UTxO,
  type UtxoInput,
} from "@meshsdk/core";
import type { ScriptAuthorizer } from "@contracts-library/meshjs";

import { chainTime, decodeSettings, type EngineProvider, findSettingsUtxo, type SettingsRef } from "../settings.js";
import { isClaimed } from "./bits.js";
import { type ClaimEarnings, claimEarnings } from "./bounty.js";
import * as tx from "./builders.js";
import type { CampaignUtxo, SettingsUtxo, ShardClaims, ShardUtxo } from "./builders.js";
import { type Credential, engineDatumFromCbor, type OutRef, sameCredential, type ShardSpec } from "./data.js";
import { claimItem, type Epoch, shardSpecs } from "./rewards.js";
import { type EngineScript, engineScript, nftName, shardTokenName } from "./script.js";

// The campaign engine wired to a provider and a wallet: it reads the chain
// (Settings, campaigns, shards, the time) and builds each action with
// ./builders.ts. Every action returns the built, UNSIGNED transaction:
// `await built.sign()` then `await built.submit()` (the wallet signs), or hand
// `built.tx` to your own signer. No Node-only dependencies, so a frontend can
// use it with a browser wallet.

export type CampaignEngineInput = {
  /** Reads chain state (UTxOs, protocol parameters, cost models) and submits. */
  provider: EngineProvider;
  /**
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)`. Every
   * address is checked against it, and time bounds are converted with its
   * slot clock.
   */
  network: NetworkInput;
  /** Pays fees and min-ada, gets the change, signs. */
  wallet: TxWallet;
  /** The Settings instance the engine is bound to (see `settingsRefFor`). */
  settings: SettingsRef;
  /** An output holding the engine script as a reference script, once deployed. */
  referenceScript?: OutRef;
};

export class CampaignEngine {
  /** The parameterised engine script, its hash (the policy id) and address. */
  readonly engine: EngineScript;
  readonly builder: TxBuilder;
  private readonly input: CampaignEngineInput;

  constructor(input: CampaignEngineInput) {
    this.input = input;
    // One builder builds every engine transaction: it reads protocol
    // parameters and cost models from the provider, and works out the
    // scripts' execution units with Mesh's local evaluator.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.engine = engineScript(
      { settingsPolicy: input.settings.policyId, settingsTokenName: input.settings.tokenName },
      this.builder.network.networkId,
    );
  }

  /** The context every builder takes. */
  context(): tx.BuildContext {
    return {
      builder: this.builder,
      engine: this.engine,
      payer: this.input.wallet,
      ...(this.input.referenceScript && { referenceScript: this.input.referenceScript }),
    };
  }

  /** The chain's time (POSIX ms): the latest block's. */
  now(): Promise<number> {
    return chainTime(this.input.provider);
  }

  // -------------------------------------------------------------------------
  // Reading the chain
  // -------------------------------------------------------------------------

  /** The Settings UTxO and the parameters it holds now. */
  async settings(): Promise<SettingsUtxo> {
    const utxo = await findSettingsUtxo(this.input.provider, this.input.settings);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.input.settings.address}. Launch it first (\`just settings-init\`).`,
      );
    }
    return { utxo, params: decodeSettings(utxo.output.plutusData!).state.params };
  }

  /** The campaign with this id, or undefined once it is closed (or never was). */
  async campaign(id: string): Promise<CampaignUtxo | undefined> {
    const utxos = await this.input.provider.fetchAddressUTxOs(
      this.engine.address,
      this.engine.hash + nftName(id),
    );
    const utxo = utxos.find((u) => u.output.plutusData !== undefined);
    return utxo && tx.readCampaign(utxo, this.engine);
  }

  /** Like `campaign`, but throws when there is none. */
  async requireCampaign(id: string): Promise<CampaignUtxo> {
    const campaign = await this.campaign(id);
    if (campaign === undefined) throw new Error(`No open campaign ${id}`);
    return campaign;
  }

  /** Every open campaign at the engine address. */
  async campaigns(): Promise<CampaignUtxo[]> {
    return this.readAll((u) => {
      const datum = engineDatumFromCbor(u.output.plutusData!);
      return datum.type === "Campaign" ? tx.readCampaign(u, this.engine) : undefined;
    });
  }

  /** The live shards of a campaign (vetoed and reclaimed ones are gone), optionally of one epoch. */
  async shards(id: string, epoch?: number): Promise<ShardUtxo[]> {
    const utxos = await this.input.provider.fetchAddressUTxOs(
      this.engine.address,
      this.engine.hash + shardTokenName(id),
    );
    return utxos
      .filter((u) => u.output.plutusData !== undefined)
      .map((u) => tx.readShard(u, this.engine))
      .filter((s) => epoch === undefined || s.datum.epoch === epoch)
      .sort((a, b) => a.datum.epoch - b.datum.epoch || a.datum.shard - b.datum.shard);
  }

  private async readAll<T>(read: (u: UTxO) => T | undefined): Promise<T[]> {
    const utxos = await this.input.provider.fetchAddressUTxOs(this.engine.address);
    return utxos.flatMap((u) => {
      if (u.output.plutusData === undefined) return [];
      try {
        const value = read(u);
        return value === undefined ? [] : [value];
      } catch {
        return []; // not an engine UTxO this code can read
      }
    });
  }

  /**
   * The leaves of `epoch` that can still be claimed now, grouped by their
   * live shard UTxO: those of `beneficiary` only, when given. Shards whose
   * claims are not open yet are left out.
   */
  async claimable(epoch: Epoch, beneficiary?: Credential): Promise<ShardClaims[]> {
    const now = await this.now();
    const live = await this.shards(epoch.campaign, epoch.epoch);
    return live.flatMap((shard) => {
      const published = epoch.shards[shard.datum.shard];
      if (published === undefined || now < shard.datum.claimableAt) return [];
      if (published.root !== shard.datum.root) {
        throw new Error(`Shard ${shard.datum.shard}: the epoch file's root is not the one on chain`);
      }
      const items = published.leaves
        .filter((leaf) => !isClaimed(shard.datum.claimed, leaf.index))
        .filter((leaf) => beneficiary === undefined || sameCredential(leaf.beneficiary, beneficiary))
        .map(claimItem);
      return items.length > 0 ? [{ shard, items }] : [];
    });
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  /** Publish the engine script as a reference script (see `deployReferenceScript`). */
  deployReferenceScript(options: { address?: string } = {}) {
    return tx.deployReferenceScript(this.context(), options);
  }

  /** Create a campaign funded by the wallet. Returns the transaction and the campaign id. */
  async createCampaign(
    args: Omit<tx.CreateCampaignArgs, "settings" | "now"> & { now?: number },
  ): Promise<{ built: BuiltTx; campaignId: string }> {
    const [settings, now] = await Promise.all([this.settings(), args.now ?? this.now()]);
    return tx.createCampaign(this.context(), { ...args, settings, now });
  }

  /** Add `amount` to a campaign's budget, and `bountyAmount` lovelace to its bounty budget. */
  async topUp(
    id: string,
    amount: bigint,
    options: { bountyAmount?: bigint; authorizer?: ScriptAuthorizer } = {},
  ): Promise<BuiltTx> {
    const [settings, campaign] = await Promise.all([this.settings(), this.requireCampaign(id)]);
    return tx.topUp(this.context(), { settings, campaign, amount, ...options });
  }

  /**
   * What a claim of a full batch of `leaves` costs an operator at its most
   * expensive, and the bounty it needs; undefined when it fits in no
   * transaction. See `quoteClaim` in ./builders.ts.
   */
  quoteClaim(terms: tx.QuoteTerms, leaves: number, minReward?: bigint): Promise<tx.ClaimQuote | undefined> {
    return tx.quoteClaim(this.context(), terms, leaves, minReward);
  }

  /**
   * Post the next epoch of a campaign: the shards of an epoch file (whose epoch
   * number must be the campaign's next), or bare shard specs.
   */
  async postEpoch(
    id: string,
    shards: Epoch | ShardSpec[],
    options: { ttlMs?: number; authorizer?: ScriptAuthorizer } = {},
  ): Promise<{ built: BuiltTx; epoch: number; claimableAt: number }> {
    const [settings, campaign, now] = await Promise.all([
      this.settings(),
      this.requireCampaign(id),
      this.now(),
    ]);
    if (!Array.isArray(shards) && shards.epoch !== campaign.datum.nextEpoch) {
      throw new Error(`The epoch file is for epoch ${shards.epoch}; the campaign is at ${campaign.datum.nextEpoch}`);
    }
    return tx.postEpoch(this.context(), {
      settings,
      campaign,
      shards: Array.isArray(shards) ? shards : shardSpecs(shards),
      now,
      ...options,
    });
  }

  /**
   * Claim a batch of leaves, from one shard or several (see `claimable`), and
   * take the bounty each shard's leaves earn unless `declineBounty`. Each shard
   * may be given as read (`ShardUtxo`) or as a plain UTxO; the same
   * holds for `veto` and `reclaim`.
   */
  async claim(
    claims: (Omit<ShardClaims, "shard"> & { shard: ShardUtxo | UtxoInput })[],
    options: { declineBounty?: boolean } = {},
  ): Promise<BuiltTx> {
    const read = claims.map((c) => ({ shard: tx.asShard(c.shard, this.engine), items: c.items }));
    return tx.claim(this.context(), { claims: read, now: await this.now(), ...options });
  }

  /** What a built claim leaves its submitter with: the bounty, less the fee and the ada it adds. */
  earnings(built: BuiltTx, claims: ShardClaims[]): ClaimEarnings {
    return claimEarnings(built, claims);
  }

  /**
   * Veto pending shards of one campaign, as its owner (default) or as the
   * Settings guardian: one shard, or several in one transaction (at most
   * `refundBatchSize()`).
   */
  async veto(
    shards: ShardUtxo | UtxoInput | (ShardUtxo | UtxoInput)[],
    options: { by?: "owner" | "guardian"; authorizer?: ScriptAuthorizer } = {},
  ): Promise<BuiltTx> {
    const [settings, now] = await Promise.all([this.settings(), this.now()]);
    return tx.veto(this.context(), { shards: this.readShards(shards), now, settings, ...options });
  }

  /**
   * Return expired shards' unclaimed funds to their funder: one shard, or
   * several of one campaign in one transaction (at most `refundBatchSize()`).
   */
  async reclaim(shards: ShardUtxo | UtxoInput | (ShardUtxo | UtxoInput)[]): Promise<BuiltTx> {
    return tx.reclaim(this.context(), { shards: this.readShards(shards), now: await this.now() });
  }

  /** Most shards one veto or reclaim transaction holds, with this engine's script source. */
  refundBatchSize(): number {
    return this.context().referenceScript !== undefined ? tx.REFUND_BATCH.withReference : tx.REFUND_BATCH.inline;
  }

  /**
   * Close a campaign: burn its NFT and pay the funder everything it holds (the
   * unallocated budget, the bounty budget and its deposit), at the owner's
   * address.
   */
  async close(id: string, options: { authorizer?: ScriptAuthorizer } = {}): Promise<BuiltTx> {
    return tx.close(this.context(), { campaign: await this.requireCampaign(id), ...options });
  }

  private readShards(shards: ShardUtxo | UtxoInput | (ShardUtxo | UtxoInput)[]): ShardUtxo[] {
    return (Array.isArray(shards) ? shards : [shards]).map((s) => tx.asShard(s, this.engine));
  }
}
