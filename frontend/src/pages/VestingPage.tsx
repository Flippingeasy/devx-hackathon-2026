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
import { assetLabel, isAda } from "../format";
import { useAsync, useNow } from "../hooks";
import { sameCredential } from "../plutus";
import { useApp } from "../state";
import { errorMessage, isBusy, signSubmitAwait, type TxPhase } from "../tx";
import {
  buildWithdrawal,
  loadVestingPositions,
  progressAt,
  scheduleAt,
  VESTING_ADDRESS,
  type VestingPosition,
} from "../vesting";

function positionKey(position: VestingPosition): string {
  return `${position.utxo.input.txHash}#${position.utxo.input.outputIndex}`;
}

function PositionCard(props: {
  position: VestingPosition;
  now: number;
  canWithdraw: boolean;
  phase: TxPhase | undefined;
  onWithdraw: () => void;
}) {
  const { position, now, canWithdraw, phase, onWithdraw } = props;
  const { datum } = position;
  const schedule = scheduleAt(position, now);
  const progress = progressAt(datum, now);
  const withdrawable = schedule.some((a) => a.withdrawable > 0n);
  const title = schedule.map((a) => assetLabel(a.policyId, a.assetName)).join(" + ") || "Vesting";
  const started = now >= datum.startTime;
  const done = now >= datum.endTime;

  return (
    <Card
      className="position"
      title={title}
      actions={
        done ? (
          <Badge tone="good">Fully vested</Badge>
        ) : started ? (
          <Badge tone="info">{Math.floor(progress * 100)}% vested</Badge>
        ) : (
          <Badge tone="warn">Starts later</Badge>
        )
      }
    >
      <div className="progress" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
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
      {schedule.map((a) => (
        <div className="stats" key={`${a.policyId}.${a.assetName}`}>
          <Stat label="Total">
            <Amount value={a.total} policy={a.policyId} name={a.assetName} />
          </Stat>
          <Stat label="Vested">
            <Amount value={a.vested} policy={a.policyId} name={a.assetName} />
          </Stat>
          <Stat label="Withdrawn">
            <Amount value={a.withdrawn} policy={a.policyId} name={a.assetName} />
          </Stat>
          <Stat
            label="Withdrawable now"
            hint={
              isAda(a.policyId, a.assetName) && !done
                ? "While anything is still vesting, the position keeps at least 1.5 ADA"
                : undefined
            }
          >
            <strong>
              <Amount value={a.withdrawable} policy={a.policyId} name={a.assetName} />
            </strong>
          </Stat>
          <Stat label="Still vesting">
            <Amount value={a.unvested} policy={a.policyId} name={a.assetName} />
          </Stat>
        </div>
      ))}
      <p className="muted small">
        After <When ms={datum.recoveryTime} now={now} /> the locker (<CredentialText credential={datum.locker} />) may
        take back whatever is still here.
      </p>
      <div className="actions">
        <button type="button" className="primary" disabled={!canWithdraw || !withdrawable || (phase && isBusy(phase))} onClick={onWithdraw}>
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

  const withdraw = async (position: VestingPosition) => {
    if (!provider || !wallet) return;
    const key = positionKey(position);
    const set = (phase: TxPhase) => setPhases((all) => ({ ...all, [key]: phase }));
    set({ step: "building" });
    try {
      const built = await buildWithdrawal(provider, wallet.api, position);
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

      {list.map((position) => (
        <PositionCard
          key={positionKey(position)}
          position={position}
          now={now}
          canWithdraw={
            !!wallet &&
            position.datum.beneficiary.kind === "key" &&
            wallet.credentials.some((c) => sameCredential(c, position.datum.beneficiary))
          }
          phase={phases[positionKey(position)]}
          onWithdraw={() => void withdraw(position)}
        />
      ))}
    </div>
  );
}
