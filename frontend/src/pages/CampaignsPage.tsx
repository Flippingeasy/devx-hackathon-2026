import type { BuiltTx } from "@meshsdk/core";
import { depositFee, type EngineParams, MAX_FEE_BPS } from "devx-hackathon-2026-off-chain";
import { type FormEvent, type ReactNode, useState } from "react";

import {
  AddressLink,
  Amount,
  AmountFigure,
  Badge,
  Card,
  CredentialText,
  Figure,
  Figures,
  Hash,
  KV,
  Loading,
  Notice,
  Row,
  TermsDetails,
  TxStatus,
  When,
} from "../components";
import { buildClose, buildReclaim, buildTopUp, buildVeto, ENGINE_STATUS, engineActions } from "../engine";
import { type CampaignView, loadEngine, loadSettings, shardPhase, type ShardView } from "../engine-state";
import { assetLabel, formatAda, formatAmount, formatDuration, isAda, parseAda, parseWhole } from "../format";
import { useAsync, useNow } from "../hooks";
import { bech32Of, type Credential, sameCredential } from "../plutus";
import { useApp } from "../state";
import { lookupTerms, termsPath, type TermsLookup } from "../terms";
import { errorMessage, isBusy, signSubmitAwait, type TxPhase } from "../tx";

/** What stops the app reading or building for the deployment, if anything. */
export function DeploymentNotice() {
  const { deployment } = useApp();
  const configured = deployment.engineReady && deployment.settingsReady;
  const engineProblem = !ENGINE_STATUS.ready && configured ? ENGINE_STATUS.reason : null;
  if (deployment.engineReady && deployment.problems.length === 0 && !engineProblem) return null;
  return (
    <Notice tone={deployment.problems.length || engineProblem ? "bad" : "info"}>
      {deployment.engineReady ? null : (
        <p>
          No engine deployment is configured yet. Once the engine is deployed on preprod, its address, script hash and
          Settings reference go in <code>src/deployment.json</code>.
        </p>
      )}
      {deployment.problems.map((problem) => (
        <p key={problem}>{problem}</p>
      ))}
      {engineProblem && <p>{engineProblem}</p>}
    </Notice>
  );
}

/** The fee rate the engine charges: the Settings rate, capped at 10%. */
function feePercent(params: EngineParams): string {
  return (Math.min(params.feeBps, MAX_FEE_BPS) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function ProtocolCard(props: {
  params: EngineParams;
  pending: { params: EngineParams; applyAfter: number } | null;
  now: number;
}) {
  const { params, pending, now } = props;
  const feeAddress = bech32Of(params.feeAddress);
  return (
    <Card
      title="Protocol settings"
      actions={params.paused ? <Badge tone="warn">Paused</Badge> : <Badge tone="good">Active</Badge>}
    >
      <Figures>
        <Figure
          label="Deposit fee"
          hint="Charged on every deposit into a campaign, rounded up"
          extra={
            params.feeBps > MAX_FEE_BPS && (
              <span className="muted small">Settings asks more; the engine caps it.</span>
            )
          }
        >
          {feePercent(params)}%
        </Figure>
        <Figure label="Shortest challenge window">{formatDuration(params.minWindow)}</Figure>
      </Figures>
      <KV>
        <Row label="Guardian" hint="May veto any epoch still in its challenge window">
          <CredentialText credential={params.guardian} />
        </Row>
        <Row label="Fee address">{feeAddress ? <AddressLink address={feeAddress} /> : "–"}</Row>
      </KV>
      {params.paused && (
        <Notice tone="warn">
          <p>
            While paused, no campaign can be created or topped up and no epoch posted. Claims, vetoes and reclaims
            still work.
          </p>
        </Notice>
      )}
      {pending && (
        <Notice tone="info">
          <p>
            A change is pending: fee {feePercent(pending.params)}%, shortest window{" "}
            {formatDuration(pending.params.minWindow)}
            {pending.params.paused ? ", paused" : ""}. It can apply <When ms={pending.applyAfter} now={now} />.
          </p>
        </Notice>
      )}
    </Card>
  );
}

/** What the terms file published here says, against the hash the campaign commits to. */
function termsBody(hash: string, result: TermsLookup | undefined, error: string | null): ReactNode {
  if (error) return <p className="muted small">The terms file could not be fetched: {error}</p>;
  if (!result) return <Loading>Looking for the terms file…</Loading>;
  switch (result.status) {
    case "verified":
      return <TermsDetails terms={result.terms} />;
    case "missing":
      return (
        <p className="muted small">
          The terms file is not published here. It would be at <code>{termsPath(hash)}</code>.
        </p>
      );
    case "mismatch":
      return (
        <Notice tone="bad">
          <p>
            The terms file published here does not hash to the campaign's value, so it is not the file the campaign
            committed to. Nothing from it is shown.
          </p>
        </Notice>
      );
    case "unreadable":
      return (
        <Notice tone="warn">
          <p>The terms file hashes to the campaign's value, but this app cannot read it: {result.reason}</p>
        </Notice>
      );
    case "unreachable":
      return <p className="muted small">The terms file could not be fetched: {result.reason}.</p>;
  }
}

/** The terms a campaign commits to: always their hash, and the terms when their file is published here. */
function TermsPanel({ hash }: { hash: string }) {
  const lookup = useAsync(() => lookupTerms(hash), [hash]);
  return (
    <>
      <h3>Terms</h3>
      <p className="small">
        Committed on chain: <Hash value={hash} keep={10} />
      </p>
      {termsBody(hash, lookup.data, lookup.error)}
    </>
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
  const canBuild = ENGINE_STATUS.ready && engineContext !== null;
  return (
    <>
      <tr>
        <td data-label="Epoch">{d.epoch}</td>
        <td data-label="Shard">{d.shard}</td>
        <td data-label="Root">
          <Hash value={d.root} />
        </td>
        <td data-label="Total" className="num">
          <Amount value={d.total} policy={d.rewardPolicy} name={d.rewardName} />
        </td>
        <td data-label="Remaining" className="num">
          <Amount value={d.remaining} policy={d.rewardPolicy} name={d.rewardName} />
        </td>
        <td data-label="Claimed leaves" className="num">
          {shard.claimedLeaves} / {d.leaves}
        </td>
        <td data-label="Claimable at">
          <span className="cell-stack">
            <When ms={d.claimableAt} now={now} />
            {phase === "challenge" && <Badge tone="warn">Challenge window</Badge>}
            {phase === "open" && <Badge tone="good">Claimable</Badge>}
            {phase === "expired" && <Badge>Deadline passed</Badge>}
          </span>
        </td>
        <td className="row-actions">
          {phase === "challenge" && vetoAs && engineActions.veto && canBuild && (
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => act(key, () => buildVeto(engineContext, shard, vetoAs))}
            >
              Veto
            </button>
          )}
          {phase === "expired" && d.remaining > 0n && engineActions.reclaim && canBuild && (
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

/** Add to a campaign's budget, paying the fee on the amount. */
function TopUpForm(props: { campaign: CampaignView; params: EngineParams; act: Act; phase: TxPhase | undefined }) {
  const { campaign, params, act, phase } = props;
  const { engineContext } = useApp();
  const [text, setText] = useState("");
  const asset = { policy: campaign.rewardPolicy, name: campaign.rewardName };
  const ada = isAda(asset.policy, asset.name);
  const amount = ada ? parseAda(text) : parseWhole(text);
  const valid = amount !== null && amount > 0n;
  const busy = phase !== undefined && isBusy(phase);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid || !engineContext) return;
    act(`topup:${campaign.id}`, () => buildTopUp(engineContext, campaign, amount));
  };

  return (
    <form className="inline-form" onSubmit={submit}>
      <input
        type="text"
        inputMode="decimal"
        placeholder={ada ? "Amount in ADA" : "Amount"}
        aria-label="Top-up amount"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <button type="submit" disabled={!valid || params.paused || busy}>
        Top up
      </button>
      <span className="muted small">
        {params.paused
          ? "Paused: no top-ups."
          : valid
            ? `Fee ${formatAmount(depositFee(amount, params), asset.policy, asset.name)}, paid on top.`
            : text.trim()
              ? ada
                ? "Enter ADA, up to six decimals."
                : "Enter whole units."
              : ""}
      </span>
    </form>
  );
}

function CampaignCard(props: {
  campaign: CampaignView;
  now: number;
  params: EngineParams | null;
  act: Act;
  phases: Record<string, TxPhase>;
}) {
  const { campaign, now, params, act, phases } = props;
  const { wallet, engineContext } = useApp();
  const [toppingUp, setToppingUp] = useState(false);
  const d = campaign.datum;
  const owner = bech32Of(campaign.owner);
  const asset = { policy: campaign.rewardPolicy, name: campaign.rewardName };
  const l = campaign.ledger;
  const guardian: Credential | null = params?.guardian ?? null;
  const isOwner = wallet?.credentials.some((c) => sameCredential(c, campaign.owner.payment)) ?? false;
  const isGuardian = guardian !== null && (wallet?.credentials.some((c) => sameCredential(c, guardian)) ?? false);
  const canBuild = ENGINE_STATUS.ready && engineContext !== null;
  const closeKey = `close:${campaign.id}`;
  const topUpKey = `topup:${campaign.id}`;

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
          {d && isOwner && engineActions.topUp && canBuild && params && (
            <button type="button" onClick={() => setToppingUp((open) => !open)}>
              {toppingUp ? "Cancel top-up" : "Top up"}
            </button>
          )}
          {d && isOwner && engineActions.close && canBuild && (
            <button
              type="button"
              className="danger"
              disabled={phases[closeKey] && isBusy(phases[closeKey])}
              onClick={() => act(closeKey, () => buildClose(engineContext, campaign))}
            >
              Close campaign
            </button>
          )}
        </>
      }
    >
      {toppingUp && d && params && (
        <TopUpForm campaign={campaign} params={params} act={act} phase={phases[topUpKey]} />
      )}
      {phases[topUpKey] && <TxStatus phase={phases[topUpKey]} />}
      {phases[closeKey] && <TxStatus phase={phases[closeKey]} />}
      <KV split>
        <Row label="Reward asset">
          {isAda(asset.policy, asset.name) ? (
            "ADA"
          ) : (
            <>
              {assetLabel(asset.policy, asset.name)} <Hash value={asset.policy} />
            </>
          )}
        </Row>
        <Row label="Unallocated budget">
          {d ? <Amount value={d.budget} policy={asset.policy} name={asset.name} /> : "–"}
        </Row>
        <Row label="Challenge window">{d ? formatDuration(d.window) : "–"}</Row>
        <Row label="Vesting">{d ? formatDuration(d.vestDuration) : "–"}</Row>
        <Row label="Recovery grace">{d ? formatDuration(d.recoveryGrace) : "–"}</Row>
        <Row label="Claim deadline">
          <When ms={campaign.claimDeadline} now={now} />
        </Row>
        <Row label="Next epoch">{d ? d.nextEpoch : "–"}</Row>
        <Row label="Funder">
          {owner ? <AddressLink address={owner} /> : <CredentialText credential={campaign.owner.payment} />}
        </Row>
        {d && (
          <Row label="Operator">
            <CredentialText credential={d.operator} />
          </Row>
        )}
      </KV>

      {d && <TermsPanel hash={d.terms} />}

      <h3>Reconciliation</h3>
      <Figures>
        <AmountFigure
          label="Funded"
          hint="Unallocated budget plus every epoch still on chain"
          value={l.funded}
          policy={asset.policy}
          name={asset.name}
        />
        <AmountFigure label="Allocated to epochs" value={l.allocated} policy={asset.policy} name={asset.name} />
        <AmountFigure label="Claimed into vesting" value={l.claimed} policy={asset.policy} name={asset.name} />
        <AmountFigure
          label="Remaining"
          hint="Unclaimed in epochs plus unallocated budget, as the datums track it, against what the UTxOs hold"
          value={l.owed}
          policy={asset.policy}
          name={asset.name}
          extra={l.covered ? <Badge tone="good">held</Badge> : <Badge tone="bad">short</Badge>}
        />
        <Figure
          label="Min-ada deposits"
          unit="ADA"
          hint="Ada locked with the campaign and its epochs to meet the ledger's minimum; it returns to the funder at close, veto or reclaim"
        >
          {formatAda(l.deposit)}
        </Figure>
        <Figure label="Leaves claimed">
          {campaign.claimedLeaves} / {campaign.totalLeaves}
        </Figure>
      </Figures>

      <h3>Epochs</h3>
      {campaign.shards.length === 0 ? (
        <p className="muted">No epoch posted yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="stack">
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
  const params = settings.data?.state.params ?? null;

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
          <ProtocolCard params={settings.data.state.params} pending={settings.data.state.pending} now={now} />
        ) : (
          <Notice tone="warn">The Settings UTxO was not found at its address.</Notice>
        ))}

      {deployment.engineReady && (
        <>
          {engine.loading && !snapshot && <Loading>Reading campaigns…</Loading>}
          {engine.error && <Notice tone="bad">Could not read the engine address: {engine.error}</Notice>}
          {snapshot && snapshot.campaigns.length === 0 && !app.tipError && (
            <section className="panel empty">
              <strong>No campaigns yet</strong>
              Nothing is locked at the engine address yet. <a href="#/create">Create a campaign</a> to start one.
            </section>
          )}
          {snapshot?.campaigns.map((campaign) => (
            <CampaignCard key={campaign.id} campaign={campaign} now={now} params={params} act={act} phases={phases} />
          ))}
          {snapshot?.referenceScript && (
            <p className="muted small">
              The engine address also holds the engine's reference script, which transactions use instead of carrying
              the script themselves.
            </p>
          )}
          {snapshot && snapshot.ignored > 0 && (
            <p className="muted small">
              {snapshot.ignored} other UTxO{snapshot.ignored === 1 ? "" : "s"} at the engine address{" "}
              {snapshot.ignored === 1 ? "is" : "are"} not a genuine campaign or epoch and{" "}
              {snapshot.ignored === 1 ? "is" : "are"} not shown.
            </p>
          )}
        </>
      )}
    </div>
  );
}
