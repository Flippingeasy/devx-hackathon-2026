import type { BuiltTx } from "@meshsdk/core";
import { useState } from "react";

import {
  AddressLink,
  Amount,
  Badge,
  Card,
  CredentialText,
  Hash,
  Loading,
  Notice,
  Stat,
  TxStatus,
  When,
} from "../components";
import type { EngineParams } from "../datum";
import { buildClose, buildReclaim, buildVeto, engineActions } from "../engine";
import {
  type CampaignView,
  loadEngine,
  loadSettings,
  shardPhase,
  type ShardView,
} from "../engine-state";
import { assetLabel, formatDuration, isAda } from "../format";
import { useAsync, useNow } from "../hooks";
import { addressToBech32, type Credential, sameCredential } from "../plutus";
import { useApp } from "../state";
import { errorMessage, isBusy, signSubmitAwait, type TxPhase } from "../tx";

export function DeploymentNotice() {
  const { deployment } = useApp();
  if (deployment.engineReady && deployment.problems.length === 0) return null;
  return (
    <Notice tone={deployment.problems.length ? "bad" : "info"}>
      {deployment.engineReady ? null : (
        <p>
          No engine deployment is configured yet. Once the engine is deployed on preprod, its address, script hash and
          Settings reference go in <code>src/deployment.json</code>.
        </p>
      )}
      {deployment.problems.map((problem) => (
        <p key={problem}>{problem}</p>
      ))}
    </Notice>
  );
}

function ProtocolCard({ params, pending, now }: { params: EngineParams; pending: { params: EngineParams; applyAfter: number } | null; now: number }) {
  const feeAddress = addressToBech32(params.feeAddress);
  return (
    <Card
      title="Protocol settings"
      actions={params.paused ? <Badge tone="warn">Paused</Badge> : <Badge tone="good">Active</Badge>}
    >
      <div className="stats">
        <Stat label="Deposit fee" hint="Charged on every deposit into a campaign">
          {(Number(params.feeBps) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}%
        </Stat>
        <Stat label="Shortest challenge window">{formatDuration(params.minWindow)}</Stat>
        <Stat label="Guardian" hint="May veto any epoch still in its challenge window">
          <CredentialText credential={params.guardian} />
        </Stat>
        <Stat label="Fee address">{feeAddress ? <AddressLink address={feeAddress} /> : "–"}</Stat>
      </div>
      {params.paused && (
        <p className="muted">While paused, no campaign can be created or topped up and no epoch posted. Claims, vetoes and reclaims still work.</p>
      )}
      {pending && (
        <p className="muted">
          A change is pending: fee {(Number(pending.params.feeBps) / 100).toFixed(2)}%, shortest window{" "}
          {formatDuration(pending.params.minWindow)}
          {pending.params.paused ? ", paused" : ""}. It can apply <When ms={pending.applyAfter} now={now} />.
        </p>
      )}
    </Card>
  );
}

type Act = (key: string, build: () => Promise<BuiltTx>) => void;

function ShardRow(props: {
  shard: ShardView;
  now: number;
  /** Whose key the wallet holds to veto with, if any. */
  vetoAs: "owner" | "guardian" | null;
  act: Act;
  phases: Record<string, TxPhase>;
}) {
  const { shard, now, vetoAs, act, phases } = props;
  const { engineContext } = useApp();
  const d = shard.datum;
  const phase = shardPhase(d, now);
  const key = `${shard.utxo.input.txHash}#${shard.utxo.input.outputIndex}`;
  const busy = phases[key] && isBusy(phases[key]);
  return (
    <>
      <tr>
        <td>{d.epoch}</td>
        <td>{d.shard}</td>
        <td>
          <Hash value={d.root} />
        </td>
        <td className="num">
          <Amount value={d.total} policy={d.rewardPolicy} name={d.rewardName} />
        </td>
        <td className="num">
          <Amount value={d.remaining} policy={d.rewardPolicy} name={d.rewardName} />
        </td>
        <td className="num">
          {shard.claimedLeaves} / {d.leaves}
        </td>
        <td>
          <When ms={d.claimableAt} now={now} />{" "}
          {phase === "challenge" && <Badge tone="warn">Challenge window</Badge>}
          {phase === "open" && <Badge tone="good">Claimable</Badge>}
          {phase === "expired" && <Badge>Deadline passed</Badge>}
        </td>
        <td className="row-actions">
          {phase === "challenge" && vetoAs && engineActions.veto && engineContext && (
            <button type="button" disabled={busy} onClick={() => act(key, () => buildVeto(engineContext, shard, vetoAs))}>
              Veto
            </button>
          )}
          {phase === "expired" && d.remaining > 0n && engineActions.reclaim && engineContext && (
            <button type="button" disabled={busy} onClick={() => act(key, () => buildReclaim(engineContext, shard))}>
              Return to funder
            </button>
          )}
        </td>
      </tr>
      {phases[key] && phases[key].step !== "idle" && (
        <tr className="status-row">
          <td colSpan={8}>
            <TxStatus phase={phases[key]} />
          </td>
        </tr>
      )}
    </>
  );
}

function CampaignCard(props: {
  campaign: CampaignView;
  now: number;
  guardian: Credential | null;
  act: Act;
  phases: Record<string, TxPhase>;
}) {
  const { campaign, now, guardian, act, phases } = props;
  const { wallet, engineContext } = useApp();
  const d = campaign.datum;
  const owner = addressToBech32(campaign.owner);
  const asset = { policy: campaign.rewardPolicy, name: campaign.rewardName };
  const l = campaign.ledger;
  const solvent = l.held >= l.owed;
  const isOwner = wallet?.credentials.some((c) => sameCredential(c, campaign.owner.payment)) ?? false;
  const isGuardian = guardian !== null && (wallet?.credentials.some((c) => sameCredential(c, guardian)) ?? false);
  const closeKey = `close:${campaign.id}`;

  return (
    <Card
      className="campaign"
      title={
        <>
          Campaign <Hash value={campaign.id} />
        </>
      }
      actions={
        <>
          <Badge tone="info">{assetLabel(asset.policy, asset.name)}</Badge>
          {d ? <Badge tone="good">Open</Badge> : <Badge>Closed</Badge>}
          {isOwner && <Badge tone="info">You fund this</Badge>}
          {d && isOwner && engineActions.close && engineContext && (
            <button
              type="button"
              disabled={phases[closeKey] && isBusy(phases[closeKey])}
              onClick={() => act(closeKey, () => buildClose(engineContext, campaign))}
            >
              Close campaign
            </button>
          )}
        </>
      }
    >
      {phases[closeKey] && <TxStatus phase={phases[closeKey]} />}
      <div className="stats">
        <Stat label="Reward asset">
          {isAda(asset.policy, asset.name) ? (
            "ADA"
          ) : (
            <>
              {assetLabel(asset.policy, asset.name)} <Hash value={asset.policy} />
            </>
          )}
        </Stat>
        <Stat label="Unallocated budget">
          {d ? <Amount value={d.budget} policy={asset.policy} name={asset.name} /> : "–"}
        </Stat>
        <Stat label="Challenge window">{d ? formatDuration(d.window) : "–"}</Stat>
        <Stat label="Vesting">{d ? formatDuration(d.vestDuration) : "–"}</Stat>
        <Stat label="Recovery grace">{d ? formatDuration(d.recoveryGrace) : "–"}</Stat>
        <Stat label="Claim deadline">
          <When ms={campaign.claimDeadline} now={now} />
        </Stat>
        <Stat label="Next epoch">{d ? d.nextEpoch : "–"}</Stat>
        <Stat label="Funder">{owner ? <AddressLink address={owner} /> : <CredentialText credential={campaign.owner.payment} />}</Stat>
        {d && (
          <Stat label="Operator">
            <CredentialText credential={d.operator} />
          </Stat>
        )}
      </div>

      <h3>Reconciliation</h3>
      <div className="ledger">
        <Stat label="Funded" hint="Unallocated budget plus every epoch still on chain">
          <Amount value={l.funded} policy={asset.policy} name={asset.name} />
        </Stat>
        <Stat label="Allocated to epochs">
          <Amount value={l.allocated} policy={asset.policy} name={asset.name} />
        </Stat>
        <Stat label="Claimed into vesting">
          <Amount value={l.claimed} policy={asset.policy} name={asset.name} />
        </Stat>
        <Stat label="Remaining" hint="Unclaimed in epochs plus unallocated budget">
          <Amount value={l.owed} policy={asset.policy} name={asset.name} />
        </Stat>
        <Stat label="Held on chain" hint="What the campaign and shard UTxOs hold, against what their datums track">
          <Amount value={l.held} policy={asset.policy} name={asset.name} />{" "}
          {solvent ? <Badge tone="good">covers</Badge> : <Badge tone="bad">short</Badge>}
        </Stat>
        <Stat label="Leaves claimed">
          {campaign.claimedLeaves} / {campaign.totalLeaves}
        </Stat>
      </div>

      <h3>Epochs</h3>
      {campaign.shards.length === 0 ? (
        <p className="muted">No epoch posted yet.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Epoch</th>
                <th>Shard</th>
                <th>Root</th>
                <th className="num">Total</th>
                <th className="num">Remaining</th>
                <th className="num">Claimed leaves</th>
                <th>Claimable at</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {campaign.shards.map((shard) => (
                <ShardRow
                  key={`${shard.utxo.input.txHash}#${shard.utxo.input.outputIndex}`}
                  shard={shard}
                  now={now}
                  vetoAs={isOwner ? "owner" : isGuardian ? "guardian" : null}
                  act={act}
                  phases={phases}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

export function CampaignsPage() {
  const app = useApp();
  const { provider, deployment, version } = app;
  const now = useNow(15_000);
  const [phases, setPhases] = useState<Record<string, TxPhase>>({});

  const engine = useAsync(
    async () => (provider && deployment.engineReady ? loadEngine(provider, deployment.deployment) : null),
    [provider, deployment, version],
  );
  const settings = useAsync(
    async () => (provider && deployment.settingsReady ? loadSettings(provider, deployment.deployment.settings) : null),
    [provider, deployment, version],
  );

  const act: Act = (key, build) => {
    const wallet = app.wallet?.api;
    if (!wallet) return;
    const set = (phase: TxPhase) => setPhases((all) => ({ ...all, [key]: phase }));
    set({ step: "building" });
    build()
      .then((built) => signSubmitAwait(built, wallet, set))
      .then(() => app.refresh())
      .catch((error: unknown) => set({ step: "failed", message: errorMessage(error) }));
  };

  const snapshot = engine.data;
  const params = settings.data?.state.current ?? null;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Campaigns</h1>
        <p className="muted">
          Every campaign at the engine address, with its epochs. A funder locks a budget; the operator posts each epoch as
          Merkle sum roots; after an epoch's challenge window, its rewards can be claimed into linear vesting.
        </p>
      </div>

      <DeploymentNotice />

      {deployment.settingsReady &&
        (settings.loading && !settings.data ? (
          <Loading>Reading protocol settings…</Loading>
        ) : settings.error ? (
          <Notice tone="bad">Could not read the protocol settings: {settings.error}</Notice>
        ) : settings.data ? (
          <ProtocolCard params={settings.data.state.current} pending={settings.data.state.pending} now={now} />
        ) : (
          <Notice tone="warn">The Settings UTxO was not found at its address.</Notice>
        ))}

      {deployment.engineReady && (
        <>
          {engine.loading && !snapshot && <Loading>Reading campaigns…</Loading>}
          {engine.error && <Notice tone="bad">Could not read the engine address: {engine.error}</Notice>}
          {snapshot && snapshot.campaigns.length === 0 && !app.tipError && (
            <Card title="No campaigns yet">
              <p className="muted">
                Nothing is locked at the engine address yet. <a href="#/create">Create a campaign</a> to start one.
              </p>
            </Card>
          )}
          {snapshot?.campaigns.map((campaign) => (
            <CampaignCard
              key={campaign.id}
              campaign={campaign}
              now={now}
              guardian={params?.guardian ?? null}
              act={act}
              phases={phases}
            />
          ))}
          {snapshot && snapshot.ignored > 0 && (
            <p className="muted small">
              {snapshot.ignored} other UTxO{snapshot.ignored === 1 ? "" : "s"} at the engine address{" "}
              {snapshot.ignored === 1 ? "is" : "are"} not a genuine campaign or epoch and {snapshot.ignored === 1 ? "is" : "are"}{" "}
              not shown.
            </p>
          )}
        </>
      )}
    </div>
  );
}
