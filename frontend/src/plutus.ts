// Strict readers for Plutus data as Mesh's `deserializeDatum` returns it:
// `{ constructor, fields }`, `{ int }`, `{ bytes }`, `{ list }`, `{ map }`,
// with ints and constructor indices as bigint. Anyone can lock a UTxO with any
// datum at a script address, so every reader checks the shape it expects and
// throws a DatumError otherwise.

import type { Credential } from "@contracts-library/meshjs";
import { serializeAddressObj } from "@meshsdk/core";

export type { Credential };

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

/** `False` is constructor 0 and `True` constructor 1, both without fields. */
export function bool(value: PlutusJson | undefined, what: string): boolean {
  const { index } = constr(value, what, 0);
  if (index !== 0 && index !== 1) throw new DatumError(`${what}: expected a Bool`);
  return index === 1;
}

/** `Option`: `Some(x)` is constructor 0 with one field, `None` constructor 1. */
export function option<T>(
  value: PlutusJson | undefined,
  what: string,
  read: (inner: PlutusJson | undefined, what: string) => T,
): T | null {
  const { index, fields } = constr(value, what);
  if (index === 1 && fields.length === 0) return null;
  if (index === 0 && fields.length === 1) return read(fields[0], what);
  throw new DatumError(`${what}: expected an Option`);
}

/** `VerificationKey(hash)` is constructor 0, `Script(hash)` constructor 1. */
export function credential(value: PlutusJson | undefined, what: string): Credential {
  const { index, fields } = constr(value, what, 1);
  const hash = bytes(fields[0], what, 28);
  if (index === 0) return { kind: "key", hash };
  if (index === 1) return { kind: "script", hash };
  throw new DatumError(`${what}: expected a credential`);
}

export type StakeCredential =
  | { kind: "inline"; credential: Credential }
  | { kind: "pointer"; slot: bigint; txIndex: bigint; certIndex: bigint };

/** A Plutus `Address`, with the data it came from to render it as bech32. */
export type PlutusAddress = {
  payment: Credential;
  stake: StakeCredential | null;
  data: PlutusJson;
};

export function address(value: PlutusJson | undefined, what: string): PlutusAddress {
  const [payment, stake] = record(value, what, 2);
  return {
    payment: credential(payment, `${what}.payment`),
    stake: option(stake, `${what}.stake`, (inner, at) => {
      const { index, fields } = constr(inner, at);
      if (index === 0 && fields.length === 1) {
        return { kind: "inline", credential: credential(fields[0], at) } as const;
      }
      if (index === 1 && fields.length === 3) {
        return {
          kind: "pointer",
          slot: int(fields[0], at),
          txIndex: int(fields[1], at),
          certIndex: int(fields[2], at),
        } as const;
      }
      throw new DatumError(`${at}: expected a stake credential`);
    }),
    data: value as PlutusJson,
  };
}

/** The address as bech32 on a test network, or null when it has no bech32 form here. */
export function addressToBech32(address: PlutusAddress, networkId = 0): string | null {
  if (address.stake?.kind === "pointer") return null;
  try {
    return serializeAddressObj(address.data as never, networkId);
  } catch {
    return null;
  }
}

export function sameCredential(a: Credential, b: Credential): boolean {
  return a.kind === b.kind && a.hash.toLowerCase() === b.hash.toLowerCase();
}
