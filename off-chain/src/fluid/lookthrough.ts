import type { Credential } from "@contracts-library/meshjs";

import { paymentCredentialOf } from "../engine/data.js";
import { credentialKey } from "../engine/rewards.js";
import { type AssetHolder, assetText, mergeHolders, type NativeAsset } from "../engine/snapshots.js";
import { checkReport, type PositionReport, type PositionSource, type Uncredited } from "./positions.js";

// Looking through scripts to the people behind them (spec/fluid-adapter.md).
//
// A receipt token such as Whirlpool's fADA can back a loan. It then sits in
// the loan's own output at a script, and whoever holds that loan's key token
// controls it. A holder list would credit the script. This finds each such
// output's key token, finds who holds the key token, and credits them, merged
// with what they hold directly.
//
// Which key token belongs to an output depends on the protocol, so a
// `LoanDecoder` says. Whirlpool has not published its format: there is no
// decoder for it here, only the interface.

/** An output at a script, as a decoder sees it. */
export type ScriptUtxo = {
  txHash: string;
  outputIndex: number;
  /** Bech32. */
  address: string;
  /** Every native asset in it, by unit (policy id and name, hex). */
  assets: { unit: string; quantity: bigint }[];
  /** CBOR hex. */
  inlineDatum?: string;
};

/** What a decoder reads from one loan. */
export type DecodedLoan = {
  /** The token whose holder controls the loan. */
  key: NativeAsset;
  /**
   * What the loan owes in the asset the campaign's token is a claim on, with
   * interest up to now, counted in that token and rounded up: 0 for a loan of
   * another asset. Leave it out when it is not known. Only `net` needs it.
   */
  debt?: bigint;
};

/** Knows one protocol's loans. */
export interface LoanDecoder {
  readonly name: string;
  /** Payment script hashes its loans sit at, hex. */
  readonly scripts: readonly string[];
  /**
   * Read one output. Null when it is not a genuine loan; throw when it is one
   * but cannot be read. "Genuine" must rest on the protocol's own NFT: anyone
   * can pay an output with any datum to a script, and a forged loan naming
   * someone else's key token could load debt onto them.
   */
  decode(utxo: ScriptUtxo): DecodedLoan | null;
}

/**
 * How tokens behind a loan count:
 * - `gross`: all of them. Deposits can be looped; see the spec.
 * - `net`: an owner's tokens, less what all their loans owe in the same asset.
 *
 * To count none, list the loan script in `exclude`: that needs no decoder.
 */
export type CollateralRule = "gross" | "net";

export type LookThroughRules = {
  decoders: LoanDecoder[];
  collateral: CollateralRule;
  /** The terms' exclusions: whatever these hold or control earns nothing. */
  exclude: Credential[];
  /** Scripts that hold for themselves, such as a multisig: credited like a wallet. */
  ownScripts: Credential[];
};

/** Debt no tokens were left to take it off: a sign of debt split from deposits. */
export type UncoveredDebt = { owner: string; amount: bigint };

export type LookThroughReport = PositionReport & { uncoveredDebt: UncoveredDebt[] };

/** Each loan script's decoder, by hash. Throws on rules that contradict each other. */
function decodersByScript(rules: LookThroughRules): Map<string, LoanDecoder> {
  const own = new Set(rules.ownScripts.map(credentialKey));
  const byScript = new Map<string, LoanDecoder>();
  for (const decoder of rules.decoders) {
    for (const script of decoder.scripts) {
      const hash = script.toLowerCase();
      if (!/^[0-9a-f]{56}$/.test(hash)) throw new Error(`${decoder.name}: ${script} is not a script hash`);
      if (byScript.has(hash)) throw new Error(`Two decoders read the script ${hash}`);
      if (own.has(credentialKey({ kind: "script", hash }))) {
        throw new Error(`The script ${hash} cannot both hold loans and hold for itself`);
      }
      byScript.set(hash, decoder);
    }
  }
  return byScript;
}

/** The decoder scripts the terms do not exclude: those whose outputs must be read. */
export function scriptsToRead(rules: LookThroughRules): string[] {
  const excluded = new Set(rules.exclude.map(credentialKey));
  return [...decodersByScript(rules).keys()].filter((hash) => !excluded.has(credentialKey({ kind: "script", hash })));
}

const refOf = (u: ScriptUtxo) => `${u.txHash.toLowerCase()}#${u.outputIndex}`;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whether an address can be credited, and if not, why not. */
type Standing =
  | { kind: "credit"; owner: string }
  | { kind: "excluded"; reason: string; detail: string }
  | { kind: "unresolved"; reason: string; detail: string };

function standingOf(address: string, excluded: Set<string>, own: Set<string>): Standing {
  let credential: Credential;
  try {
    credential = paymentCredentialOf(address);
  } catch {
    return { kind: "unresolved", reason: "no-credential", detail: `${address} has no payment credential to reward` };
  }
  const owner = credentialKey(credential);
  if (excluded.has(owner)) {
    return { kind: "excluded", reason: "terms", detail: `the terms exclude ${credential.kind} ${credential.hash}` };
  }
  if (credential.kind === "script" && !own.has(owner)) {
    return { kind: "unresolved", reason: "unknown-script", detail: `held by the unknown script ${credential.hash}` };
  }
  return { kind: "credit", owner };
}

/**
 * Credit every unit of `asset` to whoever controls it.
 *
 * `holders` is the asset's whole holder list, and `utxos` every output at the
 * scripts `scriptsToRead` names. The two must agree, address by address; when
 * they do not, they were read on either side of a transaction, and this
 * throws rather than count a token twice or not at all. Under `net`, `utxos`
 * must include loans that hold none of the asset, since they may owe it.
 *
 * A key token must exist exactly once. Its holder is credited only when it is
 * a wallet or one of `ownScripts`; a key token at any other script leaves the
 * loan unresolved, and is not followed further.
 */
export async function lookThrough(
  input: LookThroughRules & {
    asset: NativeAsset;
    holders: AssetHolder[];
    utxos: ScriptUtxo[];
    /** Every holder of a key token: empty when there is none. Must throw when it cannot tell. */
    holdersOf: (asset: NativeAsset) => Promise<AssetHolder[]>;
  },
): Promise<LookThroughReport> {
  if (input.collateral !== "gross" && input.collateral !== "net") {
    throw new Error(`Unknown collateral rule ${String(input.collateral)}`);
  }
  const decoders = decodersByScript(input);
  const excludedOwners = new Set(input.exclude.map(credentialKey));
  const ownScripts = new Set(input.ownScripts.map(credentialKey));
  const unit = `${input.asset.policyId}${input.asset.assetName}`.toLowerCase();
  if (input.holders.some((h) => h.quantity < 0n)) throw new Error("A balance cannot be negative");
  const holders = mergeHolders(input.holders);

  /** The loan script an address belongs to, unless the terms exclude it. */
  const loanScriptOf = (address: string): string | undefined => {
    let credential: Credential;
    try {
      credential = paymentCredentialOf(address);
    } catch {
      return undefined;
    }
    if (credential.kind !== "script" || excludedOwners.has(credentialKey(credential))) return undefined;
    const hash = credential.hash.toLowerCase();
    return decoders.has(hash) ? hash : undefined;
  };

  const excluded: Uncredited[] = [];
  const unresolved: Uncredited[] = [];
  const uncoveredDebt: UncoveredDebt[] = [];
  /** Per owner credential: what each of their addresses is credited, and what they owe. */
  const owners = new Map<string, { credits: Map<string, bigint>; debt: bigint }>();
  const ownerOf = (owner: string) => {
    const entry = owners.get(owner) ?? { credits: new Map<string, bigint>(), debt: 0n };
    owners.set(owner, entry);
    return entry;
  };
  const credit = (owner: string, address: string, amount: bigint) => {
    const { credits } = ownerOf(owner);
    credits.set(address, (credits.get(address) ?? 0n) + amount);
  };

  // 1. What is held directly. Loan scripts are left for step 2.
  const atLoans = new Map<string, bigint>();
  for (const { address, quantity } of holders) {
    if (loanScriptOf(address) !== undefined) {
      atLoans.set(address, quantity);
      continue;
    }
    const standing = standingOf(address, excludedOwners, ownScripts);
    if (standing.kind === "credit") credit(standing.owner, address, quantity);
    else {
      (standing.kind === "excluded" ? excluded : unresolved).push({
        where: address,
        amount: quantity,
        reason: standing.reason,
        detail: standing.detail,
      });
    }
  }

  // 2. The loan outputs, which must add up to what the holder list shows.
  const seen = new Set<string>();
  const listed = new Map<string, bigint>();
  const loans = input.utxos.map((utxo) => {
    const where = refOf(utxo);
    if (seen.has(where)) throw new Error(`The output ${where} is listed twice`);
    seen.add(where);
    const script = loanScriptOf(utxo.address);
    if (script === undefined) throw new Error(`The output ${where} is not at a loan script to read`);
    const held = utxo.assets.filter((a) => a.unit.toLowerCase() === unit);
    if (held.some((a) => a.quantity < 0n)) throw new Error(`The output ${where} holds a negative amount`);
    const amount = held.reduce((acc, a) => acc + a.quantity, 0n);
    listed.set(utxo.address, (listed.get(utxo.address) ?? 0n) + amount);
    return { utxo, where, amount, decoder: decoders.get(script)! };
  });
  for (const address of new Set([...atLoans.keys(), ...listed.keys()])) {
    const balance = atLoans.get(address) ?? 0n;
    const outputs = listed.get(address) ?? 0n;
    if (balance !== outputs) {
      throw new Error(
        `${address} holds ${balance} by the holder list but ${outputs} by its outputs: ` +
          "they were read at different moments, or one is incomplete; read both again",
      );
    }
  }

  // 3. Each loan to its key token, and the key token to its holder.
  const keyHolders = new Map<string, AssetHolder[]>();
  for (const { utxo, where, amount, decoder } of loans) {
    // Without any of the asset, a loan matters only for what it may owe.
    if (amount === 0n && input.collateral === "gross") continue;
    const unclear = (reason: string, detail: string, debt = 0n) => {
      unresolved.push({ where, amount, reason, detail });
      if (debt > 0n) uncoveredDebt.push({ owner: where, amount: debt });
    };

    let loan: DecodedLoan | null;
    try {
      loan = decoder.decode(utxo);
    } catch (error) {
      unclear("undecodable", `${decoder.name} cannot read it: ${messageOf(error)}`);
      continue;
    }
    if (loan === null) {
      // Stray outputs with none of the asset are nothing to account for.
      if (amount > 0n) unclear("not-a-loan", `${decoder.name} does not recognise it as a loan`);
      continue;
    }
    let debt = 0n;
    if (input.collateral === "net") {
      if (loan.debt === undefined) {
        unclear("unknown-debt", `${decoder.name} does not say what it owes`);
        continue;
      }
      if (loan.debt < 0n) throw new Error(`${decoder.name} read a negative debt at ${where}`);
      debt = loan.debt;
    }

    const key = assetText(loan.key).toLowerCase();
    let found = keyHolders.get(key);
    if (found === undefined) {
      found = mergeHolders(await input.holdersOf(loan.key));
      keyHolders.set(key, found);
    }
    const supply = found.reduce((acc, h) => acc + h.quantity, 0n);
    if (supply === 0n) {
      unclear("key-missing", `nobody holds its key token ${key}`, debt);
      continue;
    }
    if (supply !== 1n) {
      unclear("key-not-unique", `${supply} of its key token ${key} exist, at ${found.length} address(es)`, debt);
      continue;
    }
    const { address } = found[0]!;
    const standing = standingOf(address, excludedOwners, ownScripts);
    if (standing.kind === "unresolved") {
      unclear(`key-${standing.reason}`, `its key token ${key}: ${standing.detail}`, debt);
    } else if (standing.kind === "excluded") {
      excluded.push({ where, amount, reason: standing.reason, detail: standing.detail });
    } else {
      credit(standing.owner, address, amount);
      ownerOf(standing.owner).debt += debt;
    }
  }

  // 4. Debt comes off everything its owner holds, over all their addresses.
  const credited: AssetHolder[] = [];
  for (const [owner, { credits, debt }] of owners) {
    let left = debt;
    for (const [address, quantity] of [...credits].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const taken = left < quantity ? left : quantity;
      left -= taken;
      if (taken > 0n) {
        excluded.push({ where: address, amount: taken, reason: "debt", detail: "owed in the same asset" });
      }
      credited.push({ address, quantity: quantity - taken });
    }
    if (left > 0n) uncoveredDebt.push({ owner, amount: left });
  }

  const report: LookThroughReport = {
    credited: mergeHolders(credited),
    excluded,
    unresolved,
    total: holders.reduce((acc, h) => acc + h.quantity, 0n),
    uncoveredDebt,
  };
  checkReport(report);
  return report;
}

/** A position source that looks through loans, over whatever the caller reads the chain with. */
export function lookThroughSource(
  config: LookThroughRules & {
    asset: NativeAsset;
    /** Every holder of an asset, as `fetchHolders` returns them. */
    holdersOf: (asset: NativeAsset) => Promise<AssetHolder[]>;
    /** Every unspent output whose payment credential is this script, whatever its stake part. */
    utxosAt: (scriptHash: string) => Promise<ScriptUtxo[]>;
  },
): PositionSource & { read(): Promise<LookThroughReport> } {
  return {
    name: `look-through (${config.decoders.map((d) => d.name).join(", ") || "no decoders"}; ${config.collateral})`,
    asset: assetText(config.asset),
    async read() {
      const holders = await config.holdersOf(config.asset);
      const utxos: ScriptUtxo[] = [];
      for (const script of scriptsToRead(config)) utxos.push(...(await config.utxosAt(script)));
      return lookThrough({ ...config, holders, utxos });
    },
  };
}
