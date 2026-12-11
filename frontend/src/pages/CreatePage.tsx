import { depositFee, MAX_FEE_BPS } from "devx-hackathon-2026-off-chain";
import { type FormEvent, useState } from "react";

import {
  DurationInput,
  type DurationValue,
  durationMs,
  Field,
  Hash,
  KV,
  Notice,
  Row,
  TxStatus,
} from "../components";
import { buildCreateCampaign, type CreateCampaignRequest, ENGINE_STATUS, engineActions } from "../engine";
import { loadSettings } from "../engine-state";
import {
  assetLabel,
  formatAmount,
  formatDuration,
  groupDigits,
  hexToText,
  parseAda,
  parseWhole,
  shortHex,
  textToHex,
} from "../format";
import { useAsync, useNow } from "../hooks";
import type { Credential } from "../plutus";
import { useApp } from "../state";
import { errorMessage, isBusy, signSubmitAwait, type TxPhase } from "../tx";
import { DeploymentNotice } from "./CampaignsPage";
import { NEW_TERMS, resolveTerms, type TermsInput, TermsSection } from "./TermsSection";

const DAY = 24 * 60 * 60 * 1000;

/** A datetime-local value (local time, minutes) for a POSIX time. */
function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

type AssetChoice = { kind: "ada" } | { kind: "token"; unit: string } | { kind: "other" };

export function CreatePage() {
  const app = useApp();
  const { provider, deployment, wallet, engineContext, version } = app;
  const now = useNow(30_000);

  const [asset, setAsset] = useState<AssetChoice>({ kind: "ada" });
  const [otherPolicy, setOtherPolicy] = useState("");
  const [otherName, setOtherName] = useState("");
  const [budgetText, setBudgetText] = useState("");
  const [challenge, setChallenge] = useState<DurationValue>({ amount: "1", unit: "hours" });
  const [vesting, setVesting] = useState<DurationValue>({ amount: "30", unit: "days" });
  const [grace, setGrace] = useState<DurationValue>({ amount: "30", unit: "days" });
  const [deadlineText, setDeadlineText] = useState(() => toLocalInput(Date.now() + 90 * DAY));
  const [operatorMode, setOperatorMode] = useState<"wallet" | "other">("wallet");
  const [operatorKind, setOperatorKind] = useState<Credential["kind"]>("key");
  const [operatorHash, setOperatorHash] = useState("");
  const [termsInput, setTermsInput] = useState<TermsInput>(NEW_TERMS);
  const [phase, setPhase] = useState<TxPhase>({ step: "idle" });
  const [created, setCreated] = useState<string | null>(null);

  const settings = useAsync(
    async () => (provider && deployment.settingsReady ? loadSettings(provider, deployment.deployment.settings) : null),
    [provider, deployment, version],
  );
  const balance = useAsync(async () => (wallet ? wallet.api.getBalance() : []), [wallet, version]);
  const params = settings.data?.state.params ?? null;
  const tokens = (balance.data ?? []).filter((a) => a.unit !== "lovelace");

  // The reward asset, from the choice made.
  let rewardPolicy = "";
  let rewardName = "";
  let assetError: string | null = null;
  if (asset.kind === "token") {
    rewardPolicy = asset.unit.slice(0, 56);
    rewardName = asset.unit.slice(56);
  } else if (asset.kind === "other") {
    rewardPolicy = otherPolicy.trim().toLowerCase();
    const name = otherName.trim();
    rewardName = /^([0-9a-fA-F]{2})*$/.test(name) ? name.toLowerCase() : textToHex(name);
    if (!/^[0-9a-f]{56}$/.test(rewardPolicy)) assetError = "A policy id is 28 bytes of hex.";
    else if (rewardName.length > 64) assetError = "An asset name is at most 32 bytes.";
  }
  if (!assetError && rewardPolicy && rewardPolicy === deployment.deployment.engine.scriptHash) {
    assetError = "The engine's own tokens cannot be a reward.";
  }
  const ada = asset.kind === "ada";

  const budget = ada ? parseAda(budgetText) : parseWhole(budgetText);
  const budgetError =
    budgetText.trim() === "" ? null : budget === null || budget <= 0n ? "Enter an amount above zero." : null;
  const held = ada
    ? null
    : (balance.data ?? []).find((a) => a.unit === rewardPolicy + rewardName)?.quantity ?? null;

  const windowMs = durationMs(challenge);
  const vestMs = durationMs(vesting);
  const graceMs = durationMs(grace);
  const windowError =
    windowMs === null
      ? "Enter a duration."
      : params && windowMs < params.minWindow
        ? `The protocol's shortest challenge window is ${formatDuration(params.minWindow)}.`
        : null;
  const deadline = new Date(deadlineText).getTime();
  const deadlineError = !Number.isFinite(deadline)
    ? "Pick a date and time."
    : windowMs !== null && deadline <= now + windowMs + 15 * 60 * 1000
      ? "The deadline must leave room for at least one challenge window."
      : null;

  let operator: Credential | null = null;
  let operatorError: string | null = null;
  if (operatorMode === "wallet") {
    operator = wallet?.credentials[0] ?? null;
  } else if (/^[0-9a-fA-F]{56}$/.test(operatorHash.trim())) {
    operator = { kind: operatorKind, hash: operatorHash.trim().toLowerCase() };
  } else if (operatorHash.trim()) {
    operatorError = "A key or script hash is 28 bytes of hex.";
  }

  const fee = params && budget !== null && budget > 0n ? depositFee(budget, params) : null;

  const terms = resolveTerms(termsInput);
  const termsHash = terms !== null && "terms" in terms ? terms.terms.hash : null;

  const request: CreateCampaignRequest | null =
    wallet &&
    operator &&
    termsHash &&
    budget !== null &&
    budget > 0n &&
    !assetError &&
    !budgetError &&
    windowMs !== null &&
    !windowError &&
    vestMs !== null &&
    graceMs !== null &&
    !deadlineError
      ? {
          rewardPolicy,
          rewardName,
          terms: termsHash,
          budget,
          window: windowMs,
          vestDuration: vestMs,
          recoveryGrace: graceMs,
          claimDeadline: deadline,
          operator,
          owner: wallet.changeAddress,
        }
      : null;

  const busy = isBusy(phase);
  const ready = engineActions.createCampaign && ENGINE_STATUS.ready && params !== null && !params.paused;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!request || !engineContext) return;
    setCreated(null);
    setPhase({ step: "building" });
    try {
      const { built, campaignId } = await buildCreateCampaign(engineContext, request);
      setCreated(campaignId);
      await signSubmitAwait(built, engineContext.wallet, setPhase);
      app.refresh();
    } catch (error) {
      setPhase({ step: "failed", message: errorMessage(error) });
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <h1>Create a campaign</h1>
        <p className="muted">
          Lock a reward budget at the engine. Your operator then posts each epoch's rewards as Merkle sum roots, and
          claimants receive them through linear vesting. You can veto an epoch during its challenge window, and
          anything unclaimed after the deadline returns to you.
        </p>
      </div>

      <DeploymentNotice />
      {params?.paused && <Notice tone="warn">The protocol is paused: no campaign can be created until it resumes.</Notice>}

      <form className="form" onSubmit={(e) => void submit(e)}>
        <section className="panel">
          <h2>Reward</h2>
          <div className="form-grid">
            <Field label="Reward asset" error={assetError}>
              <select
                value={asset.kind === "token" ? asset.unit : asset.kind}
                onChange={(e) => {
                  const value = e.target.value;
                  setAsset(value === "ada" || value === "other" ? { kind: value } : { kind: "token", unit: value });
                }}
              >
                <option value="ada">ADA</option>
                {tokens.map((t) => (
                  <option key={t.unit} value={t.unit}>
                    {assetLabel(t.unit.slice(0, 56), t.unit.slice(56))} ({shortHex(t.unit.slice(0, 56), 4)}) –{" "}
                    {groupDigits(BigInt(t.quantity))} in wallet
                  </option>
                ))}
                <option value="other">Another token…</option>
              </select>
            </Field>
            <Field
              label={`Budget${ada ? " (ADA)" : ""}`}
              error={budgetError}
              hint={
                held !== null
                  ? `Your wallet holds ${groupDigits(BigInt(held))}.`
                  : ada
                    ? "Up to six decimals."
                    : "Whole units of the token."
              }
            >
              <input
                type="text"
                inputMode="decimal"
                placeholder={ada ? "1000" : "1000000"}
                value={budgetText}
                onChange={(e) => setBudgetText(e.target.value)}
              />
            </Field>
            {asset.kind === "other" && (
              <>
                <Field label="Policy id">
                  <input
                    type="text"
                    spellCheck={false}
                    placeholder="28 bytes of hex"
                    value={otherPolicy}
                    onChange={(e) => setOtherPolicy(e.target.value)}
                  />
                </Field>
                <Field
                  label="Asset name"
                  hint={otherName && rewardName ? `hex ${shortHex(rewardName, 8)}${hexToText(rewardName) ? ` = “${hexToText(rewardName)}”` : ""}` : "Hex, or plain text."}
                >
                  <input type="text" spellCheck={false} value={otherName} onChange={(e) => setOtherName(e.target.value)} />
                </Field>
              </>
            )}
          </div>
        </section>

        <section className="panel">
          <TermsSection input={termsInput} onChange={setTermsInput} />
        </section>

        <section className="panel">
          <h2>Schedule</h2>
          <div className="form-grid">
            <Field
              label="Challenge window"
              error={windowError}
              hint="Each epoch waits this long before claims open; you or the guardian can veto it meanwhile."
            >
              <DurationInput value={challenge} onChange={setChallenge} />
            </Field>
            <Field label="Vesting duration" error={vestMs === null ? "Enter a duration." : null} hint="Each claim vests linearly over this time.">
              <DurationInput value={vesting} onChange={setVesting} />
            </Field>
            <Field
              label="Recovery grace"
              error={graceMs === null ? "Enter a duration." : null}
              hint="After vesting ends plus this, you may recover what a claimant never withdrew."
            >
              <DurationInput value={grace} onChange={setGrace} />
            </Field>
            <Field label="Claim deadline" error={deadlineError} hint="After it, unclaimed epoch funds can return to you.">
              <input type="datetime-local" value={deadlineText} onChange={(e) => setDeadlineText(e.target.value)} />
            </Field>
          </div>
        </section>

        <section className="panel">
          <h2>Operator</h2>
          <div className="form-grid">
            <Field label="Who posts epochs" error={operatorError}>
              <select value={operatorMode} onChange={(e) => setOperatorMode(e.target.value as "wallet" | "other")}>
                <option value="wallet">My wallet's key</option>
                <option value="other">Another key or script</option>
              </select>
            </Field>
            {operatorMode === "wallet" ? (
              <Field label="Operator key hash">
                <div className="readonly">{operator ? <Hash value={operator.hash} keep={10} /> : "Connect a wallet"}</div>
              </Field>
            ) : (
              <Field label="Operator credential">
                <div className="duration">
                  <select value={operatorKind} onChange={(e) => setOperatorKind(e.target.value as Credential["kind"])}>
                    <option value="key">Key</option>
                    <option value="script">Script</option>
                  </select>
                  <input
                    type="text"
                    spellCheck={false}
                    placeholder="28 bytes of hex"
                    value={operatorHash}
                    onChange={(e) => setOperatorHash(e.target.value)}
                  />
                </div>
              </Field>
            )}
          </div>
        </section>

        <section className="panel">
          <h2>Summary</h2>
          <KV>
            <Row label="Budget">{budget !== null && budget > 0n ? formatAmount(budget, rewardPolicy, rewardName) : "–"}</Row>
            <Row label="Fee" hint="Paid to the protocol's fee address on every deposit, rounded up">
              {fee !== null && params
                ? `${formatAmount(fee, rewardPolicy, rewardName)} (${(Math.min(params.feeBps, MAX_FEE_BPS) / 100).toFixed(2)}%)`
                : "–"}
            </Row>
            <Row
              label="You deposit"
              hint="Plus the campaign output's minimum ada, which returns to you when the campaign closes"
            >
              {fee !== null && budget !== null ? formatAmount(budget + fee, rewardPolicy, rewardName) : "–"}
            </Row>
            <Row label="Funder">{wallet ? "your wallet's change address" : "–"}</Row>
            <Row label="Terms" hint="The hash of the terms file, which the campaign commits to">
              {termsHash ? <Hash value={termsHash} /> : "–"}
            </Row>
          </KV>

          <div className="actions">
            <button type="submit" className="primary" disabled={!ready || !request || !engineContext || busy}>
              Create campaign
            </button>
            {!wallet && <span className="muted small">Connect a wallet to fund the campaign.</span>}
            {wallet && !termsHash && <span className="muted small">State the campaign's terms first.</span>}
            {wallet && deployment.settingsReady && settings.data === null && (
              <span className="muted small">The protocol settings were not found, so the fee is unknown.</span>
            )}
          </div>
          <TxStatus phase={phase} />
          {created && phase.step === "confirmed" && (
            <p className="tx-status good">
              Campaign <Hash value={created} /> is open. <a href="#/campaigns">See it on the Campaigns page.</a>
            </p>
          )}
        </section>
      </form>
    </div>
  );
}
