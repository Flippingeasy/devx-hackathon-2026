// Epoch files: the leaves an operator publishes for one epoch of a campaign,
// with their proofs. The Claim page reads them from public/epochs/ (listed at
// /epochs/index.json), from a URL, or from a file on disk.
//
// Format (amounts may be JSON numbers or decimal strings):
//
//   {
//     "campaign": "<28-byte campaign id, hex>",
//     "epoch": 0,
//     "shards": [
//       {
//         "shard": 0,
//         "root": "<32-byte root, hex>",
//         "total": "1000000",
//         "leaves": [
//           {
//             "index": 0,
//             "beneficiary": { "kind": "key", "hash": "<28-byte key hash, hex>" },
//             "amount": "250000",
//             "proof": [{ "hash": "<32 bytes, hex>", "sum": "750000", "left": false }]
//           }
//         ]
//       }
//     ]
//   }
//
// It is what the off-chain library's `epochToJson` writes; other fields
// (`total`, a leaf's `address`, `period`, `balanceDays`) are ignored. A
// beneficiary may also be written as a bare key hash or a bech32 address (its
// payment credential is used). A file may hold a single shard at the top level
// (root, total, leaves) instead of a "shards" list.

import { deserializeAddress } from "@meshsdk/core";

import type { Leaf, ProofStep } from "./merkle";
import type { Credential } from "./plutus";

export type EpochLeaf = Leaf & { proof: ProofStep[] };

export type EpochShard = {
  shard: number;
  root: string;
  total: bigint;
  leaves: EpochLeaf[];
};

export type EpochFile = {
  /** Where it was loaded from, to show and to tell files apart. */
  source: string;
  campaign: string;
  epoch: number;
  shards: EpochShard[];
};

export class EpochFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EpochFileError";
  }
}

type Json = Record<string, unknown>;

const U64_LIMIT = 1n << 64n;

function object(value: unknown, at: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new EpochFileError(`${at}: expected an object`);
  }
  return value as Json;
}

function array(value: unknown, at: string): unknown[] {
  if (!Array.isArray(value)) throw new EpochFileError(`${at}: expected a list`);
  return value;
}

function hex(value: unknown, at: string, length: number): string {
  if (typeof value !== "string" || !new RegExp(`^[0-9a-fA-F]{${length * 2}}$`).test(value)) {
    throw new EpochFileError(`${at}: expected ${length} bytes of hex`);
  }
  return value.toLowerCase();
}

function whole(value: unknown, at: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new EpochFileError(`${at}: expected a whole number`);
  }
  return value;
}

/** A u64 amount, from a JSON number or a decimal string. */
function amount(value: unknown, at: string): bigint {
  let parsed: bigint | null = null;
  if (typeof value === "number" && Number.isSafeInteger(value)) parsed = BigInt(value);
  else if (typeof value === "string" && /^\d+$/.test(value.trim())) parsed = BigInt(value.trim());
  else if (typeof value === "bigint") parsed = value;
  if (parsed === null || parsed < 0n || parsed >= U64_LIMIT) {
    throw new EpochFileError(`${at}: expected a whole amount below 2^64`);
  }
  return parsed;
}

/** `{ kind, hash }`, a bare key hash, or a bech32 address. */
export function beneficiary(value: unknown, at: string): Credential {
  if (typeof value === "string") {
    const text = value.trim();
    if (/^[0-9a-fA-F]{56}$/.test(text)) return { kind: "key", hash: text.toLowerCase() };
    if (/^addr(_test)?1/.test(text)) {
      try {
        const { pubKeyHash, scriptHash } = deserializeAddress(text);
        if (pubKeyHash) return { kind: "key", hash: pubKeyHash.toLowerCase() };
        if (scriptHash) return { kind: "script", hash: scriptHash.toLowerCase() };
      } catch {
        // reported below
      }
    }
    throw new EpochFileError(`${at}: expected a key hash or an address`);
  }
  const record = object(value, at);
  const kind = record.kind ?? record.type;
  if (kind !== "key" && kind !== "script") {
    throw new EpochFileError(`${at}.kind: expected "key" or "script"`);
  }
  return { kind, hash: hex(record.hash, `${at}.hash`, 28) };
}

function proofStep(value: unknown, at: string): ProofStep {
  const record = object(value, at);
  if (typeof record.left !== "boolean") throw new EpochFileError(`${at}.left: expected true or false`);
  return { hash: hex(record.hash, `${at}.hash`, 32), sum: amount(record.sum, `${at}.sum`), left: record.left };
}

function leaf(value: unknown, at: string): EpochLeaf {
  const record = object(value, at);
  return {
    index: whole(record.index, `${at}.index`, 0xffffffff),
    beneficiary: beneficiary(record.beneficiary, `${at}.beneficiary`),
    amount: amount(record.amount, `${at}.amount`),
    proof: array(record.proof ?? [], `${at}.proof`).map((step, i) => proofStep(step, `${at}.proof[${i}]`)),
  };
}

function shard(value: unknown, at: string, position: number): EpochShard {
  const record = object(value, at);
  const leaves = record.leaves ?? record.claims;
  return {
    shard: record.shard === undefined ? position : whole(record.shard, `${at}.shard`),
    root: hex(record.root, `${at}.root`, 32),
    total: amount(record.total, `${at}.total`),
    leaves: array(leaves, `${at}.leaves`).map((item, i) => leaf(item, `${at}.leaves[${i}]`)),
  };
}

export function parseEpochFile(json: unknown, source: string): EpochFile {
  const top = object(json, "file");
  const shards = Array.isArray(top.shards)
    ? top.shards.map((item, i) => shard(item, `shards[${i}]`, i))
    : [shard(top, "file", 0)];
  const seen = new Set<number>();
  for (const s of shards) {
    if (seen.has(s.shard)) throw new EpochFileError(`shard ${s.shard} appears twice`);
    seen.add(s.shard);
  }
  return {
    source,
    campaign: hex(top.campaign, "campaign", 28),
    epoch: whole(top.epoch, "epoch"),
    shards,
  };
}

/** The epoch files in public/epochs, as URLs. */
export async function listEpochFiles(): Promise<string[]> {
  const response = await fetch("/epochs/index.json", { cache: "no-store" });
  if (!response.ok) return [];
  const body = (await response.json()) as { files?: unknown };
  return Array.isArray(body.files)
    ? body.files.filter((name): name is string => typeof name === "string").map((name) => `/epochs/${name}`)
    : [];
}

export async function fetchEpochFile(url: string): Promise<EpochFile> {
  let response: Response;
  try {
    response = await fetch(url, { cache: "no-store" });
  } catch {
    throw new EpochFileError(`Could not reach ${url}`);
  }
  if (!response.ok) throw new EpochFileError(`${url} answered ${response.status}`);
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new EpochFileError(`${url} is not JSON`);
  }
  return parseEpochFile(json, url);
}

export async function readEpochFile(file: File): Promise<EpochFile> {
  let json: unknown;
  try {
    json = JSON.parse(await file.text());
  } catch {
    throw new EpochFileError(`${file.name} is not JSON`);
  }
  return parseEpochFile(json, file.name);
}
