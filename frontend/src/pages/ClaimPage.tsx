import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";

import { claimInBatches, type ClaimOutcome, type ClaimProgress } from "../claim-flow";
import {
  batchCount,
  checkShard,
  indexShards,
  type LeafRow,
  leafRows,
  type LeafStatus,
  type ShardCheck,
  termsMismatch,
} from "../claims";
import {
  Amount,
  AmountFigure,
  Badge,
  Card,
  Figures,
  Hash,
  Loading,
  Notice,
  type Tone,
  TxLink,
  TxStatus,
  useBeneficiary,
  When,
} from "../components";
import { ENGINE_STATUS, engineActions, MAX_CLAIMS_PER_TX } from "../engine";
import { loadEngine } from "../engine-state";
import { type EpochFile, type EpochShard, fetchEpochFile, listEpochFiles, readEpochFile } from "../epochs";
import { useAsync, useNow } from "../hooks";
import { useApp } from "../state";
import { errorMessage } from "../tx";
import { DeploymentNotice } from "./CampaignsPage";

type Loaded = { source: string; file?: EpochFile; error?: string };

const STATUS: Record<LeafStatus, { label: string; tone: Tone; hint: string }> = {
  claimable: { label: "Claimable", tone: "good", hint: "Claim it into vesting now." },
  claimed: { label: "Claimed", tone: "neutral", hint: "Already paid into vesting: see the Vesting page." },
  challenge: { label: "Challenge window", tone: "warn", hint: "Claims open when the epoch's challenge window ends." },
  expired: { label: "Deadline passed", tone: "neutral", hint: "The campaign's claim deadline has passed." },
  missing: {
    label: "Not on chain",
    tone: "neutral",
    hint: "No shard on chain for it: not posted yet, vetoed, or returned to the funder.",
  },
  mismatch: { label: "Root differs", tone: "bad", hint: "The file does not match the root posted on chain." },
  invalid: { label: "Proof fails", tone: "bad", hint: "The leaf's proof does not verify against the root on chain." },
  zero: { label: "Nothing to claim", tone: "neutral", hint: "The leaf's amount is zero." },
};

const CHECK: Record<ShardCheck["status"], { label: string; tone: Tone }> = {
  verified: { label: "matches the root on chain", tone: "good" },
  partial: { label: "root matches; partial file", tone: "info" },
  corrupt: { label: "leaves do not hash to the root on chain", tone: "bad" },
  mismatch: { label: "differs from the root on chain", tone: "bad" },
  missing: { label: "not on chain", tone: "neutral" },
};

function FileSummary(props: {
  loaded: Loaded;
  checks: ShardCheck[];
  /** The file's terms and the campaign's, when they differ. */
  mismatch: { file: string; campaign: string } | null;
  onRemove: () => void;
}) {
  const { loaded, checks, mismatch, onRemove } = props;
  const { file } = loaded;
  return (
    <li className="file">
      <div className="file-head">
        <span className="mono">{loaded.source}</span>
        <button type="button" className="link" onClick={onRemove}>
          Remove
        </button>
      </div>
      {loaded.error && <p className="field-error">{loaded.error}</p>}
      {file && (
        <>
          <p className="muted small">
            Campaign <Hash value={file.campaign} />, epoch {file.epoch}: {file.shards.length} shard
            {file.shards.length === 1 ? "" : "s"}, {file.shards.reduce((n, s) => n + s.leaves.length, 0)} leaves.
          </p>
          <p className="shard-checks">
            {file.shards.map((shard, i) => (
              <span key={shard.shard} className="shard-check">
                Shard {shard.shard} <Badge tone={CHECK[checks[i].status].tone}>{CHECK[checks[i].status].label}</Badge>
              </span>
            ))}
          </p>
        </>
      )}
      {mismatch && (
        <Notice tone="bad">
          <p>
            Terms differ: this file says it was computed under terms <Hash value={mismatch.file} />, but the campaign
            commits to terms <Hash value={mismatch.campaign} />. Its rewards may not follow the rule the campaign
            promised. While an epoch is in its challenge window, its funder or the guardian can veto it.
          </p>
        </Notice>
      )}
    </li>
  );
}

export function ClaimPage() {
  const app = useApp();
  const { provider, deployment, version, wallet, engineContext } = app;
  const now = useNow(15_000);
  const { beneficiary, picker } = useBeneficiary();
  const [files, setFiles] = useState<Loaded[]>([]);
  const [url, setUrl] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<ClaimProgress | null>(null);
  const [outcome, setOutcome] = useState<ClaimOutcome | null>(null);

  const addLoaded = useCallback((loaded: Loaded) => {
    setFiles((all) => [...all.filter((f) => f.source !== loaded.source), loaded]);
  }, []);

  const loadUrl = useCallback(
    (source: string) =>
      fetchEpochFile(source).then(
        (file) => addLoaded({ source, file }),
        (error: unknown) => addLoaded({ source, error: errorMessage(error) }),
      ),
    [addLoaded],
  );

  // The files published with the app, in public/epochs.
  useEffect(() => {
    listEpochFiles().then((urls) => urls.forEach((u) => void loadUrl(u)), () => undefined);
  }, [loadUrl]);

  const engine = useAsync(
    async () => (provider && deployment.engineReady ? loadEngine(provider, deployment.deployment) : null),
    [provider, deployment, version],
  );
  const onChain = useMemo(
    () => indexShards(engine.data?.campaigns.flatMap((c) => c.shards) ?? []),
    [engine.data],
  );
  const parsed = useMemo(() => files.flatMap((f) => (f.file ? [f.file] : [])), [files]);
  // Checking a whole shard hashes every leaf, so do it once per file and chain read.
  const checks = useMemo(() => {
    const map = new Map<EpochShard, ShardCheck>();
    for (const file of parsed) for (const shard of file.shards) map.set(shard, checkShard(file, shard, onChain));
    return map;
  }, [parsed, onChain]);
  const credentialKey = beneficiary.credentials.map((c) => `${c.kind}:${c.hash}`).join(",");
  const rows = useMemo(
    () =>
      leafRows(parsed, onChain, beneficiary.credentials, now, (file, shard) =>
        checks.get(shard) ?? checkShard(file, shard, onChain),
      ),
    // `credentialKey` stands for `beneficiary.credentials`, a new array on every render.
    [parsed, onChain, checks, credentialKey, now],
  );
  const claimable = rows.filter((r) => r.status === "claimable");
  const chosen = claimable.filter((r) => selected.has(r.key));
  const transactions = batchCount(chosen, MAX_CLAIMS_PER_TX);

  const submitUrl = (event: FormEvent) => {
    event.preventDefault();
    const source = url.trim();
    if (!source) return;
    void loadUrl(source).then(() => setUrl(""));
  };

  const onPick = (list: FileList | null) => {
    for (const file of Array.from(list ?? [])) {
      readEpochFile(file).then(
        (epoch) => addLoaded({ source: file.name, file: epoch }),
        (error: unknown) => addLoaded({ source: file.name, error: errorMessage(error) }),
      );
    }
  };

  const toggle = (row: LeafRow) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(row.key)) next.delete(row.key);
      else next.add(row.key);
      return next;
    });

  // One transaction per batch, signed in turn; each re-reads the chain first.
  const claim = async () => {
    if (!engineContext || chosen.length === 0) return;
    setBusy(true);
    setOutcome(null);
    const result = await claimInBatches(engineContext, chosen, setProgress);
    setOutcome(result);
    if (!result.error) setSelected(new Set());
    setBusy(false);
    setProgress(null);
    app.refresh();
  };

  // Totals of the rows by asset, for the summary line.
  const totals = new Map<string, { policy: string; name: string; claimable: bigint; claimed: bigint }>();
  for (const row of rows) {
    const d = row.onChain?.datum;
    if (!d) continue;
    const key = `${d.rewardPolicy}.${d.rewardName}`;
    const t = totals.get(key) ?? { policy: d.rewardPolicy, name: d.rewardName, claimable: 0n, claimed: 0n };
    if (row.status === "claimable") t.claimable += row.leaf.amount;
    if (row.status === "claimed") t.claimed += row.leaf.amount;
    totals.set(key, t);
  }

  return (
    <div className="page">
      <div className="page-head">
        <h1>Claim rewards</h1>
        <p className="muted">
          Each epoch's rewards are published as a file of leaves with Merkle proofs. Load the files, check them against
          the roots on chain, and claim your leaves: each claim pays into linear vesting for you.
        </p>
      </div>

      <DeploymentNotice />

      <Card title="Epoch files">
        {files.length === 0 ? (
          <p className="muted">No epoch files loaded. Files in public/epochs load on their own; add others below.</p>
        ) : (
          <ul className="files">
            {files.map((loaded) => (
              <FileSummary
                key={loaded.source}
                loaded={loaded}
                checks={
                  loaded.file?.shards.map((s) => checks.get(s) ?? checkShard(loaded.file!, s, onChain)) ?? []
                }
                mismatch={loaded.file ? termsMismatch(loaded.file, engine.data?.campaigns ?? []) : null}
                onRemove={() => setFiles((all) => all.filter((f) => f.source !== loaded.source))}
              />
            ))}
          </ul>
        )}
        <form className="inline-form" onSubmit={submitUrl}>
          <input
            type="url"
            placeholder="https://… epoch file URL"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            aria-label="Epoch file URL"
          />
          <button type="submit" disabled={!url.trim()}>
            Load URL
          </button>
          <label className="button">
            Open file…
            <input
              type="file"
              accept="application/json,.json"
              multiple
              hidden
              onChange={(e) => {
                onPick(e.target.files);
                e.target.value = ""; // so the same file can be picked again
              }}
            />
          </label>
        </form>
      </Card>

      <Card title="Your rewards">
        {picker}
        {engine.loading && !engine.data && deployment.engineReady && <Loading>Reading epochs on chain…</Loading>}
        {engine.error && <Notice tone="bad">Could not read the engine address: {engine.error}</Notice>}
        {beneficiary.credentials.length === 0 ? (
          <p className="muted">Connect a wallet, or enter an address above, to see its rewards.</p>
        ) : rows.length === 0 ? (
          <p className="muted">No leaves for this beneficiary in the loaded files.</p>
        ) : (
          <>
            {totals.size > 0 && (
              <Figures>
                {[...totals.values()].flatMap((t) => [
                  <AmountFigure
                    key={`${t.policy}.${t.name}.claimable`}
                    label="Claimable"
                    value={t.claimable}
                    policy={t.policy}
                    name={t.name}
                  />,
                  <AmountFigure
                    key={`${t.policy}.${t.name}.claimed`}
                    label="Claimed"
                    value={t.claimed}
                    policy={t.policy}
                    name={t.name}
                  />,
                ])}
              </Figures>
            )}
            <div className="table-wrap">
              <table className="stack">
                <thead>
                  <tr>
                    <th />
                    <th>Campaign</th>
                    <th>Epoch</th>
                    <th>Shard</th>
                    <th>Leaf</th>
                    <th className="num">Amount</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const d = row.onChain?.datum;
                    const status = STATUS[row.status];
                    return (
                      <tr key={row.key}>
                        <td data-label="Claim">
                          <input
                            type="checkbox"
                            aria-label="Select to claim"
                            disabled={row.status !== "claimable" || busy}
                            checked={selected.has(row.key)}
                            onChange={() => toggle(row)}
                          />
                        </td>
                        <td data-label="Campaign">
                          <Hash value={row.campaign} />
                        </td>
                        <td data-label="Epoch">{row.epoch}</td>
                        <td data-label="Shard">{row.shard}</td>
                        <td data-label="Leaf">{row.leaf.index}</td>
                        <td data-label="Amount" className="num">
                          {d ? (
                            <Amount value={row.leaf.amount} policy={d.rewardPolicy} name={d.rewardName} />
                          ) : (
                            row.leaf.amount.toString()
                          )}
                        </td>
                        <td data-label="Status" title={status.hint}>
                          <span className="cell-stack">
                            <Badge tone={status.tone}>{status.label}</Badge>
                            {row.status === "challenge" && d && (
                              <span className="muted small">
                                opens <When ms={d.claimableAt} now={now} />
                              </span>
                            )}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="actions">
              {claimable.length > 0 && (
                <button
                  type="button"
                  className="link"
                  disabled={busy}
                  onClick={() => setSelected(new Set(claimable.map((r) => r.key)))}
                >
                  Select all claimable
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={!engineActions.claim || !ENGINE_STATUS.ready || !engineContext || chosen.length === 0 || busy}
                onClick={() => void claim()}
              >
                Claim {chosen.length > 0 ? `${chosen.length} leaf${chosen.length === 1 ? "" : "s"}` : "selected"}
              </button>
              {!wallet && <span className="muted small">Connect a wallet to pay the fees and sign.</span>}
              {wallet && transactions > 1 && !busy && (
                <span className="muted small">
                  One transaction holds at most {MAX_CLAIMS_PER_TX} leaves of one shard, so this takes {transactions}{" "}
                  transactions, each signed in your wallet.
                </span>
              )}
            </div>
            {progress && (
              <div className="batch">
                <p className="batch-count">
                  Transaction {progress.batch} of {progress.batches}: {progress.claimed} of {progress.total} leaves
                  claimed so far.
                </p>
                {progress.note ? (
                  <p className="tx-status info">{progress.note}</p>
                ) : (
                  <TxStatus phase={progress.phase} />
                )}
              </div>
            )}
            {outcome && (
              <div className={`tx-status ${outcome.error ? "bad" : "good"}`}>
                {outcome.error && <p>{outcome.error}</p>}
                <p className={outcome.error ? "muted" : undefined}>
                  {outcome.claimed === 0
                    ? "Nothing was claimed."
                    : `Claimed ${outcome.claimed} leaf${outcome.claimed === 1 ? "" : "s"} into vesting.`}{" "}
                  {outcome.hashes.map((hash) => (
                    <span key={hash}>
                      <TxLink hash={hash} />{" "}
                    </span>
                  ))}
                </p>
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
}
