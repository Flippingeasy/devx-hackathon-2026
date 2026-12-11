// Small building blocks shared by the pages.

import { deserializeAddress } from "@meshsdk/core";
import { type ReactNode, useState } from "react";

import { explorer } from "./chain";
import {
  amountParts,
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

/**
 * How a state reads: good (claimable, matches the chain) in green, waiting
 * (a challenge window) in amber, wrong (vetoed, a mismatch) in red,
 * informational in blue, and closed or neutral in grey.
 */
export type Tone = "neutral" | "good" | "warn" | "bad" | "info";

/** A white panel with a heading, and actions on its right. */
export function Card(props: { title: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`panel ${props.className ?? ""}`}>
      <header className="panel-head">
        <h2>{props.title}</h2>
        {props.actions && <div className="panel-actions">{props.actions}</div>}
      </header>
      {props.children}
    </section>
  );
}

/** A status pill. */
export function Badge({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`pill ${tone}`}>{children}</span>;
}

export function Notice({ tone = "info", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <div className={`notice ${tone}`} role={tone === "bad" ? "alert" : undefined}>
      {children}
    </div>
  );
}

export function Loading({ children = "Loading…" }: { children?: ReactNode }) {
  return <p className="muted loading">{children}</p>;
}

export function Amount({ value, policy, name }: { value: bigint; policy: string; name: string }) {
  return <span className="amount">{formatAmount(value, policy, name)}</span>;
}

/** Key figures: big tabular numbers, each with its label under it. */
export function Figures({ children }: { children: ReactNode }) {
  return <div className="stats">{children}</div>;
}

export function Figure(props: { label: string; children: ReactNode; unit?: string; hint?: string; extra?: ReactNode }) {
  // Long figures, such as ada with six decimals, are set smaller so the number keeps its unit beside it.
  const length = (typeof props.children === "string" ? props.children.length : 0) + (props.unit?.length ?? 0);
  const size = length >= 16 ? " longer" : length >= 12 ? " long" : "";
  return (
    <div className="stat" title={props.hint}>
      <b className={`stat-value${size}`}>
        {props.children}
        {props.unit && <small> {props.unit}</small>}
      </b>
      <span className="stat-label">{props.label}</span>
      {props.extra}
    </div>
  );
}

/** An amount as a key figure: the number large, its unit small. */
export function AmountFigure(props: {
  label: string;
  value: bigint;
  policy: string;
  name: string;
  hint?: string;
  extra?: ReactNode;
}) {
  const { value, unit } = amountParts(props.value, props.policy, props.name);
  return (
    <Figure label={props.label} unit={unit} hint={props.hint} extra={props.extra}>
      {value}
    </Figure>
  );
}

/** Label and value rows; `split` lays them out in two columns where there is room. */
export function KV({ children, split = false }: { children: ReactNode; split?: boolean }) {
  return <dl className={split ? "kv split" : "kv"}>{children}</dl>;
}

export function Row({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <div title={hint}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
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
      {formatDate(ms)} <span className="muted rel">({formatRelative(ms, now)})</span>
    </span>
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
      <KV split>
        <Row label="Name">{terms.name}</Row>
        <Row label="Qualifying asset" hint="Holding it is what qualifies for rewards">
          {assetLabel(policyId, assetName)} <Hash value={policyId} />
        </Row>
        <Row label="Never qualify">
          {terms.exclude.length === 0
            ? "nobody excluded"
            : terms.exclude.map((c) => (
                <span className="cred" key={`${c.kind}:${c.hash}`}>
                  <CredentialText credential={c} />
                </span>
              ))}
        </Row>
        <Row label="Epoch length">{termsDuration(terms.epoch)}</Row>
        <Row label="Snapshots">{terms.snapshots === undefined ? "–" : `every ${termsDuration(terms.snapshots)}`}</Row>
      </KV>
      <p className="muted small rule">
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
      return <p className="tx-status info">Building the transaction…</p>;
    case "signing":
      return <p className="tx-status info">Waiting for your wallet to sign…</p>;
    case "submitting":
      return <p className="tx-status info">Submitting…</p>;
    case "confirming":
      return (
        <p className="tx-status info">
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

export function Field(props: {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
  /** Take the form grid's whole width. */
  wide?: boolean;
}) {
  return (
    <label className={props.wide ? "field wide" : "field"}>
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
      <p className="muted small">
        {parsed
          ? `Showing ${parsed.kind === "key" ? "key" : "script"} ${shortHex(parsed.hash, 6)}.`
          : wallet && !lookup.trim()
            ? `Showing ${wallet.name}: ${wallet.credentials.length} key${wallet.credentials.length === 1 ? "" : "s"}.`
            : "Connect a wallet, or enter an address or key hash."}
      </p>
      <div className="lookup-row">
        <input
          type="text"
          placeholder="addr_test1… or key hash"
          value={lookup}
          spellCheck={false}
          onChange={(e) => setLookup(e.target.value)}
          aria-label="Address or key hash"
        />
        {lookup.trim() && (
          <button type="button" className="link" onClick={() => setLookup("")}>
            {wallet ? "Back to my wallet" : "Clear"}
          </button>
        )}
      </div>
      {lookup.trim() && !parsed && <p className="field-error">Not a preprod address or key hash.</p>}
    </div>
  );
  return { beneficiary, picker };
}
