import { useState } from "react";

import {
  AddressLink,
  Amount,
  Badge,
  Card,
  CredentialText,
  Loading,
  Notice,
  Stat,
  TxStatus,
  useBeneficiary,
  When,
} from "../components";
import { assetLabel, formatAda, isAda } from "../format";
import { useAsync, useNow } from "../hooks";
import { sameCredential } from "../plutus";
import { useApp } from "../state";
import { errorMessage, isBusy, signSubmitAwait, type TxPhase } from "../tx";
import {
  buildWithdrawal,
  loadMinAdaParams,
  loadVestingPositions,
  type MinAdaParams,
  positionAt,
  progressAt,
  VESTING_ADDRESS,
  type VestingUtxo,
  withdrawnOf,
} from "../vesting";

function positionKey(vesting: VestingUtxo): string {
  return `${vesting.utxo.input.txHash}#${vesting.utxo.input.outputIndex}`;
}

function PositionCard(props: {
  vesting: VestingUtxo;
  now: number;
  params: MinAdaParams | undefined;
  canWithdraw: boolean;
  phase: TxPhase | undefined;
  onWithdraw: () => void;
}) {
  const { vesting, now, params, canWithdraw, phase, onWithdraw } = props;
  const { datum } = vesting;
  const position = positionAt(vesting, now, params);
  const progress = progressAt(datum, now);
  const withdrawable = position.assets.some((a) => a.withdrawable > 0n);
  const title = position.assets.map((a) => assetLabel(a.policyId, a.assetName)).join(" + ") || "Vesting";
  const started = now >= datum.startTime;

  return (
    <Card
      className="position"
      title={title}
      actions={
        position.fullyVested ? (
          <Badge tone="good">Fully vested</Badge>
        ) : started ? (
          <Badge tone="info">{Math.floor(progress * 100)}% vested</Badge>
        ) : (
          <Badge tone="warn">Starts later</Badge>
        )
      }
    >
      <div
        className="progress"
        role="progressbar"
        aria-valuenow={Math.round(progress * 100)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className="progress-bar" style={{ width: `${progress * 100}%` }} />
      </div>
      <div className="schedule muted small">
        <span>
          From <When ms={datum.startTime} now={now} />
        </span>
        <span>
          until <When ms={datum.endTime} now={now} />
        </span>
      </div>
      {position.assets.map((a) => (
        <div className="stats" key={`${a.policyId}.${a.assetName}`}>
          <Stat label="Total">
            <Amount value={a.total} policy={a.policyId} name={a.assetName} />
          </Stat>
          <Stat label="Vested">
            <Amount value={a.vested} policy={a.policyId} name={a.assetName} />
          </Stat>
          <Stat label="Withdrawn">
            <Amount value={withdrawnOf(a)} policy={a.policyId} name={a.assetName} />
          </Stat>
          <Stat
            label="Withdrawable now"
            hint={
              isAda(a.policyId, a.assetName) && position.minLovelace > 0n
                ? `While anything is still vesting, the position keeps at least ${formatAda(position.minLovelace)} ADA`
                : undefined
            }
          >
            <strong>
              <Amount value={a.withdrawable} policy={a.policyId} name={a.assetName} />
            </strong>
          </Stat>
          <Stat label="Still vesting">
            <Amount value={a.locked} policy={a.policyId} name={a.assetName} />
          </Stat>
        </div>
      ))}
      <p className="muted small">
        After <When ms={datum.recoveryTime} now={now} /> the locker (<CredentialText credential={datum.locker} />) may
        take back whatever is still here.
      </p>
      <div className="actions">
        <button
          type="button"
          className="primary"
          disabled={!canWithdraw || !withdrawable || (phase !== undefined && isBusy(phase))}
          onClick={onWithdraw}
        >
          Withdraw
        </button>
        {!canWithdraw && <span className="muted small">Connect the beneficiary's wallet to withdraw.</span>}
      </div>
      {phase && <TxStatus phase={phase} />}
    </Card>
  );
}

export function VestingPage() {
  const app = useApp();
  const { provider, wallet, version } = app;
  const now = useNow(5_000);
  const { beneficiary, picker } = useBeneficiary();
  const [phases, setPhases] = useState<Record<string, TxPhase>>({});
  const credentialKey = beneficiary.credentials.map((c) => `${c.kind}:${c.hash}`).join(",");

  const positions = useAsync(
    async () => (provider ? loadVestingPositions(provider, beneficiary.credentials) : []),
    [provider, credentialKey, version],
  );
  // Sizes what a partial withdrawal leaves behind; until it loads, the library's default.
  const params = useAsync(async () => (provider ? loadMinAdaParams(provider) : undefined), [provider]);

  const withdraw = async (vesting: VestingUtxo) => {
    if (!provider || !wallet) return;
    const key = positionKey(vesting);
    const set = (phase: TxPhase) => setPhases((all) => ({ ...all, [key]: phase }));
    set({ step: "building" });
    try {
      const built = await buildWithdrawal(provider, wallet.api, vesting);
      await signSubmitAwait(built, wallet.api, set);
      app.refresh();
    } catch (error) {
      set({ step: "failed", message: errorMessage(error) });
    }
  };

  const list = positions.data ?? [];

  return (
    <div className="page">
      <div className="page-head">
        <h1>Vesting</h1>
        <p className="muted">
          Every claimed reward vests linearly in a ContractsLibrary vesting position. Withdraw what has vested at any
          time; the rest stays locked until it vests.
        </p>
      </div>

      <Card title="Your positions">
        {picker}
        {!provider ? (
          <Notice tone="warn">Connect to a provider to read positions.</Notice>
        ) : beneficiary.credentials.length === 0 ? (
          <p className="muted">Connect a wallet, or enter an address above, to see its vesting positions.</p>
        ) : positions.loading && !positions.data ? (
          <Loading>Reading the vesting address…</Loading>
        ) : positions.error ? (
          <Notice tone="bad">Could not read the vesting address: {positions.error}</Notice>
        ) : list.length === 0 ? (
          <p className="muted">No vesting positions for this beneficiary.</p>
        ) : (
          <p className="muted">
            {list.length} position{list.length === 1 ? "" : "s"} at the vesting address{" "}
            <AddressLink address={VESTING_ADDRESS} />.
          </p>
        )}
      </Card>

      {list.map((vesting) => (
        <PositionCard
          key={positionKey(vesting)}
          vesting={vesting}
          now={now}
          params={params.data}
          canWithdraw={
            !!wallet &&
            vesting.datum.beneficiary.kind === "key" &&
            wallet.credentials.some((c) => sameCredential(c, vesting.datum.beneficiary))
          }
          phase={phases[positionKey(vesting)]}
          onWithdraw={() => void withdraw(vesting)}
        />
      ))}
    </div>
  );
}
