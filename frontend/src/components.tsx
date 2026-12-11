// Small building blocks shared by the pages.

import { deserializeAddress } from "@meshsdk/core";
import { type ReactNode, useState } from "react";

import { explorer } from "./chain";
import {
  assetLabel,
  DURATION_UNITS,
  type DurationUnit,
  formatAmount,
  formatDate,
  formatDuration,
  formatRelative,
  shortAddress,
  shortHex,
} from "./format";
import { type Credential, sameCredential } from "./plutus";
import { useApp } from "./state";
import { assetOf, durationOf, type Terms } from "./terms";
import type { TxPhase } from "./tx";

export type Tone = "neutral" | "good" | "warn" | "bad" | "info";

export function Card(props: { title: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${props.className ?? ""}`}>
      <header className="card-head">
        <h2>{props.title}</h2>
        {props.actions && <div className="card-actions">{props.actions}</div>}
      </header>
      {props.children}
    </section>
  );
}

export function Badge({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function Notice({ tone = "info", children }: { tone?: Tone; children: ReactNode }) {
  return <div className={`notice ${tone}`}>{children}</div>;
}

export function Loading({ children = "Loading…" }: { children?: ReactNode }) {
  return <p className="muted">{children}</p>;
}

export function Amount({ value, policy, name }: { value: bigint; policy: string; name: string }) {
  return <span className="amount">{formatAmount(value, policy, name)}</span>;
}

/** A hash, shortened, that copies the whole value when clicked. */
export function Hash({ value, keep = 6 }: { value: string; keep?: number }) {
  const [copied, setCopied] = useState(false);
  if (!value) return <span className="muted">none</span>;
  const copy = () => {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };
  return (
    <button type="button" className="hash" title={`${value} (click to copy)`} onClick={copy}>
      {copied ? "copied" : shortHex(value, keep)}
    </button>
  );
}

export function AddressLink({ address }: { address: string }) {
  return (
    <a className="mono" href={explorer.address(address)} target="_blank" rel="noreferrer" title={address}>
      {shortAddress(address)}
    </a>
  );
}

export function TxLink({ hash }: { hash: string }) {
  return (
    <a className="mono" href={explorer.tx(hash)} target="_blank" rel="noreferrer" title={hash}>
      {shortHex(hash, 8)}
    </a>
  );
}

export function CredentialText({ credential }: { credential: Credential }) {
  return (
    <span>
      {credential.kind === "key" ? "key " : "script "}
      <Hash value={credential.hash} />
    </span>
  );
}

export function When({ ms, now }: { ms: number; now: number }) {
  return (
    <span title={new Date(ms).toISOString()}>
      {formatDate(ms)} <span className="muted">({formatRelative(ms, now)})</span>
    </span>
  );
}

export function Stat({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <div className="stat" title={hint}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{children}</div>
    </div>
  );
}

/** A terms duration ("1d") for people to read, or a dash when the terms leave it out. */
function termsDuration(text: string | undefined): string {
  if (text === undefined) return "–";
  const ms = durationOf(text);
  return ms === null ? text : formatDuration(ms);
}

/** A campaign's terms in plain words: who qualifies and how each epoch's budget is split. */
export function TermsDetails({ terms }: { terms: Terms }) {
  const { policyId, assetName } = assetOf(terms);
  return (
    <>
      <div className="stats">
        <Stat label="Name">{terms.name}</Stat>
        <Stat label="Qualifying asset" hint="Holding it is what qualifies for rewards">
          {assetLabel(policyId, assetName)} <Hash value={policyId} />
        </Stat>
        <Stat label="Never qualify">
          {terms.exclude.length === 0
            ? "nobody excluded"
            : terms.exclude.map((c) => (
                <div key={`${c.kind}:${c.hash}`}>
                  <CredentialText credential={c} />
                </div>
              ))}
        </Stat>
        <Stat label="Epoch length">{termsDuration(terms.epoch)}</Stat>
        <Stat label="Snapshots">{terms.snapshots === undefined ? "–" : `every ${termsDuration(terms.snapshots)}`}</Stat>
      </div>
      <p className="muted small">
        Each epoch's budget is split pro-rata to balance × time: a holder's share is how much of the qualifying asset it
        held multiplied by how long it held it, over the same sum for every qualifying holder. Splitting a holding
        across wallets changes nothing but rounding.
      </p>
    </>
  );
}

export function TxStatus({ phase }: { phase: TxPhase }) {
  switch (phase.step) {
    case "idle":
      return null;
    case "building":
      return <p className="tx-status">Building the transaction…</p>;
    case "signing":
      return <p className="tx-status">Waiting for your wallet to sign…</p>;
    case "submitting":
      return <p className="tx-status">Submitting…</p>;
    case "confirming":
      return (
        <p className="tx-status">
          Submitted <TxLink hash={phase.hash} />. Waiting for it to reach a block…
        </p>
      );
    case "confirmed":
      return (
        <p className="tx-status good">
          Confirmed in a block: <TxLink hash={phase.hash} />
        </p>
      );
    case "unconfirmed":
      return (
        <p className="tx-status warn">
          Submitted <TxLink hash={phase.hash} />, but not seen in a block yet. Check the explorer.
        </p>
      );
    case "failed":
      return <p className="tx-status bad">{phase.message}</p>;
  }
}

export function Field(props: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{props.label}</span>
      {props.children}
      {props.error ? (
        <span className="field-error">{props.error}</span>
      ) : (
        props.hint && <span className="field-hint">{props.hint}</span>
      )}
    </label>
  );
}

export type DurationValue = { amount: string; unit: DurationUnit };

/** A duration as ms, or null when the amount is not a positive number. */
export function durationMs(value: DurationValue): number | null {
  const n = Number(value.amount);
  return Number.isFinite(n) && n > 0 ? Math.round(n * DURATION_UNITS[value.unit]) : null;
}

export function DurationInput({ value, onChange }: { value: DurationValue; onChange: (next: DurationValue) => void }) {
  return (
    <div className="duration">
      <input
        type="number"
        min="0"
        step="any"
        inputMode="decimal"
        value={value.amount}
        onChange={(e) => onChange({ ...value, amount: e.target.value })}
      />
      <select value={value.unit} onChange={(e) => onChange({ ...value, unit: e.target.value as DurationUnit })}>
        {Object.keys(DURATION_UNITS).map((unit) => (
          <option key={unit} value={unit}>
            {unit}
          </option>
        ))}
      </select>
    </div>
  );
}

/** A bech32 address or a 28-byte key hash as the payment credential it names. */
export function parseLookup(text: string): Credential | null {
  const value = text.trim();
  if (/^[0-9a-fA-F]{56}$/.test(value)) return { kind: "key", hash: value.toLowerCase() };
  if (!/^addr(_test)?1/.test(value)) return null;
  try {
    const { pubKeyHash, scriptHash } = deserializeAddress(value);
    if (pubKeyHash) return { kind: "key", hash: pubKeyHash.toLowerCase() };
    if (scriptHash) return { kind: "script", hash: scriptHash.toLowerCase() };
  } catch {
    // not an address
  }
  return null;
}

export type Beneficiary = {
  credentials: Credential[];
  /** Whether the credentials are the connected wallet's own keys. */
  fromWallet: boolean;
};

/**
 * Whose rewards a page shows: the connected wallet's keys, or the address or
 * key hash typed in, which works without a wallet.
 */
export function useBeneficiary(): { beneficiary: Beneficiary; picker: ReactNode } {
  const { wallet } = useApp();
  const [lookup, setLookup] = useState("");
  const parsed = lookup.trim() ? parseLookup(lookup) : null;
  const beneficiary: Beneficiary = parsed
    ? { credentials: [parsed], fromWallet: wallet?.credentials.some((c) => sameCredential(c, parsed)) ?? false }
    : { credentials: lookup.trim() ? [] : (wallet?.credentials ?? []), fromWallet: !lookup.trim() && !!wallet };

  const picker = (
    <div className="lookup">
      <span className="muted">
        {parsed
          ? `Showing ${parsed.kind === "key" ? "key" : "script"} ${shortHex(parsed.hash, 6)}.`
          : wallet && !lookup.trim()
            ? `Showing ${wallet.name}: ${wallet.credentials.length} key${wallet.credentials.length === 1 ? "" : "s"}.`
            : "Connect a wallet, or enter an address or key hash."}
      </span>
      <input
        type="text"
        placeholder="addr_test1… or key hash"
        value={lookup}
        spellCheck={false}
        onChange={(e) => setLookup(e.target.value)}
        aria-label="Address or key hash"
      />
      {lookup.trim() && !parsed && <span className="field-error">Not a preprod address or key hash.</span>}
      {lookup.trim() && (
        <button type="button" className="link" onClick={() => setLookup("")}>
          {wallet ? "Back to my wallet" : "Clear"}
        </button>
      )}
    </div>
  );
  return { beneficiary, picker };
}
