// Strict readers for Plutus data as Mesh's `deserializeDatum` returns it:
// `{ constructor, fields }`, `{ int }`, `{ bytes }`, `{ list }`, with ints and
// constructor indices as bigint. The off-chain library decodes the engine's own
// datums; these read the ContractsLibrary vesting datum (see ./datum.ts),
// which no library decodes. Anyone can lock a UTxO with any datum at a script
// address, so every reader checks the shape it expects.

import {
  addressToBech32,
  type Credential,
  type PlutusAddress,
  sameCredential,
} from "devx-hackathon-2026-off-chain";

import { NETWORK_ID } from "./chain";

export type { Credential, PlutusAddress };
export { sameCredential };

/** An address from a datum as preprod bech32, or null when it has no such form. */
export function bech32Of(address: PlutusAddress): string | null {
  try {
    return addressToBech32(address, NETWORK_ID);
  } catch {
    return null;
  }
}

export type PlutusJson = {
  constructor?: unknown;
  fields?: PlutusJson[];
  int?: unknown;
  bytes?: unknown;
  list?: PlutusJson[];
};

export class DatumError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatumError";
  }
}

/**
 * A constructor's index and fields. Every JS object inherits a `constructor`
 * property, so check its type, not its presence.
 */
export function constr(
  value: PlutusJson | undefined,
  what: string,
  arity?: number,
): { index: number; fields: PlutusJson[] } {
  const index = value?.constructor;
  if ((typeof index !== "bigint" && typeof index !== "number") || !Array.isArray(value?.fields)) {
    throw new DatumError(`${what}: expected a constructor`);
  }
  if (arity !== undefined && value.fields.length !== arity) {
    throw new DatumError(`${what}: expected ${arity} fields, found ${value.fields.length}`);
  }
  return { index: Number(index), fields: value.fields };
}

/** A record: constructor 0 with exactly `arity` fields. */
export function record(value: PlutusJson | undefined, what: string, arity: number): PlutusJson[] {
  const { index, fields } = constr(value, what, arity);
  if (index !== 0) throw new DatumError(`${what}: expected constructor 0, found ${index}`);
  return fields;
}

export function int(value: PlutusJson | undefined, what: string): bigint {
  const raw = value?.int;
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number" && Number.isSafeInteger(raw)) return BigInt(raw);
  throw new DatumError(`${what}: expected an integer`);
}

/** An integer that fits a JS number exactly, such as a POSIX time in ms. */
export function safeInt(value: PlutusJson | undefined, what: string): number {
  const n = int(value, what);
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new DatumError(`${what}: integer out of range`);
  }
  return Number(n);
}

/** Bytes as lowercase hex, optionally of an exact byte length. */
export function bytes(value: PlutusJson | undefined, what: string, length?: number): string {
  const raw = value?.bytes;
  if (typeof raw !== "string" || !/^([0-9a-fA-F]{2})*$/.test(raw)) {
    throw new DatumError(`${what}: expected bytes`);
  }
  if (length !== undefined && raw.length !== length * 2) {
    throw new DatumError(`${what}: expected ${length} bytes, found ${raw.length / 2}`);
  }
  return raw.toLowerCase();
}

export function list(value: PlutusJson | undefined, what: string): PlutusJson[] {
  if (!Array.isArray(value?.list)) throw new DatumError(`${what}: expected a list`);
  return value.list;
}

/** `VerificationKey(hash)` is constructor 0, `Script(hash)` constructor 1. */
export function credential(value: PlutusJson | undefined, what: string): Credential {
  const { index, fields } = constr(value, what, 1);
  const hash = bytes(fields[0], what, 28);
  if (index === 0) return { kind: "key", hash };
  if (index === 1) return { kind: "script", hash };
  throw new DatumError(`${what}: expected a credential`);
}
