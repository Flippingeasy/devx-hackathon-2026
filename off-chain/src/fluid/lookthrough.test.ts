import type { Credential } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { addressToBech32, paymentCredentialOf } from "../engine/data.js";
import { allocate, snapshotsFromJson } from "../engine/rewards.js";
import { appendSnapshot, type AssetHolder, assetText, type NativeAsset, snapshotFileToJson } from "../engine/snapshots.js";
import {
  type LoanDecoder,
  lookThrough,
  type LookThroughReport,
  type LookThroughRules,
  lookThroughSource,
  type ScriptUtxo,
  scriptsToRead,
} from "./lookthrough.js";
import { type PositionReport, sumOf, toSnapshotEntry } from "./positions.js";

// SYNTHETIC. Nothing here is chain data, and the loan format is invented for
// these tests: Whirlpool has published none. `lookthrough.mainnet.test.ts`
// runs the same resolver over real outputs.

const hash = (n: number) => n.toString(16).padStart(56, "0");
const key = (n: number): Credential => ({ kind: "key", hash: hash(n) });
const script = (n: number): Credential => ({ kind: "script", hash: hash(n) });
const at = (payment: Credential, stake?: number) =>
  addressToBech32(
    { payment, stake: stake === undefined ? null : { kind: "inline", credential: key(stake) } },
    0,
  );

const FADA: NativeAsset = { policyId: "fa".repeat(28), assetName: "66414441" };
const FADA_UNIT = `${FADA.policyId}${FADA.assetName}`;
const KEYS = "ce".repeat(28);
const [ALICE, BOB, CAROL] = [key(1), key(2), key(3)];
const [LOANS, MULTISIG, DEX, STRANGER] = [script(100), script(101), script(102), script(103)];
const keyToken = (name: string): NativeAsset => ({ policyId: KEYS, assetName: name });

/** The invented format: the datum is JSON in hex, `{ key, debt? }`. Synthetic, not Whirlpool's. */
const syntheticDecoder: LoanDecoder = {
  name: "synthetic test loan",
  scripts: [LOANS.hash],
  decode(utxo) {
    if (utxo.inlineDatum === undefined) return null;
    const datum = JSON.parse(Buffer.from(utxo.inlineDatum, "hex").toString()) as { key: string; debt?: string };
    return { key: keyToken(datum.key), ...(datum.debt !== undefined && { debt: BigInt(datum.debt) }) };
  },
};

let nextTx = 1;
function loan(name: string, amount: bigint, options: { debt?: bigint; stake?: number; datum?: string } = {}): ScriptUtxo {
  const datum = JSON.stringify({ key: name, ...(options.debt !== undefined && { debt: options.debt.toString() }) });
  return {
    txHash: (nextTx++).toString(16).padStart(64, "0"),
    outputIndex: 0,
    address: at(LOANS, options.stake),
    assets: amount === 0n ? [] : [{ unit: FADA_UNIT, quantity: amount }],
    inlineDatum: options.datum ?? Buffer.from(datum).toString("hex"),
  };
}

type World = { wallets?: AssetHolder[]; loans?: ScriptUtxo[]; keys?: Record<string, AssetHolder[]> };
const one = (address: string): AssetHolder[] => [{ address, quantity: 1n }];

/** The chain a world describes: its holder list includes the loan outputs. */
function read(world: World, rules: Partial<LookThroughRules> = {}): Promise<LookThroughReport> {
  const loans = world.loans ?? [];
  return lookThrough({
    asset: FADA,
    decoders: [syntheticDecoder],
    collateral: "gross",
    exclude: [],
    ownScripts: [],
    ...rules,
    holders: [
      ...(world.wallets ?? []),
      ...loans.flatMap((u) => u.assets.map((a) => ({ address: u.address, quantity: a.quantity }))),
    ],
    utxos: loans,
    holdersOf: async (asset) => world.keys?.[asset.assetName] ?? [],
  });
}

const credited = (r: PositionReport) => new Map(r.credited.map((h) => [h.address, h.quantity]));

describe("looking through loans", () => {
  it("credits a loan's tokens to its key holder, on top of what they hold directly", async () => {
    const report = await read({
      wallets: [{ address: at(ALICE), quantity: 40n }, { address: at(BOB), quantity: 5n }],
      loans: [loan("a1", 60n)],
      keys: { a1: one(at(ALICE)) },
    });
    expect(credited(report)).toEqual(new Map([[at(ALICE), 100n], [at(BOB), 5n]]));
    expect(report).toMatchObject({ excluded: [], unresolved: [], total: 105n });
  });

  it("adds up several loans of one owner, at several stake credentials", async () => {
    const report = await read({
      loans: [loan("a1", 10n), loan("a2", 20n, { stake: 7 }), loan("a3", 30n, { stake: 7 })],
      keys: { a1: one(at(ALICE)), a2: one(at(ALICE)), a3: one(at(ALICE)) },
    });
    expect(credited(report)).toEqual(new Map([[at(ALICE), 60n]]));
  });

  it("reports a loan whose key token is missing, duplicated or at several addresses", async () => {
    const report = await read({
      loans: [loan("a1", 1n), loan("a2", 2n), loan("a3", 4n)],
      keys: { a2: [...one(at(ALICE)), ...one(at(BOB))], a3: [{ address: at(CAROL), quantity: 2n }] },
    });
    expect(report.credited).toEqual([]);
    expect(report.unresolved.map((u) => [u.reason, u.amount])).toEqual([
      ["key-missing", 1n],
      ["key-not-unique", 2n],
      ["key-not-unique", 4n],
    ]);
  });

  it("credits a multisig that holds the key, only when it is listed", async () => {
    const world = { loans: [loan("a1", 9n)], keys: { a1: one(at(MULTISIG)) } };
    const unlisted = await read(world);
    expect(unlisted.credited).toEqual([]);
    expect(unlisted.unresolved).toMatchObject([{ reason: "key-unknown-script", amount: 9n }]);
    const listed = await read(world, { ownScripts: [MULTISIG] });
    expect(credited(listed)).toEqual(new Map([[at(MULTISIG), 9n]]));
  });

  it("does not follow a key token locked in a loan", async () => {
    const report = await read({ loans: [loan("a1", 9n)], keys: { a1: one(at(LOANS)) } });
    expect(report.unresolved).toMatchObject([{ reason: "key-unknown-script", amount: 9n }]);
  });

  it("reports outputs it cannot read or does not recognise, with their amounts", async () => {
    const stray = { ...loan("x", 3n), inlineDatum: undefined };
    const report = await read({ loans: [loan("x", 8n, { datum: "00" }), stray] });
    expect(report.unresolved.map((u) => [u.reason, u.amount])).toEqual([["undecodable", 8n], ["not-a-loan", 3n]]);
  });

  it("leaves out what the terms exclude: a pool, an owner, or the loan script itself", async () => {
    const world = {
      wallets: [{ address: at(DEX), quantity: 50n }, { address: at(BOB), quantity: 1n }],
      loans: [loan("a1", 10n)],
      keys: { a1: one(at(ALICE)) },
    };
    const owner = await read(world, { exclude: [DEX, ALICE] });
    expect(credited(owner)).toEqual(new Map([[at(BOB), 1n]]));
    expect(sumOf(owner.excluded)).toBe(60n);

    const rules = { decoders: [syntheticDecoder], collateral: "gross" as const, exclude: [DEX, LOANS], ownScripts: [] };
    expect(scriptsToRead(rules)).toEqual([]);
    const collateral = await read({ wallets: [...world.wallets, { address: at(LOANS), quantity: 10n }] }, rules);
    expect(credited(collateral)).toEqual(new Map([[at(BOB), 1n]]));
    expect(sumOf(collateral.excluded)).toBe(60n);
  });

  it("reports an unknown script's and a Byron address's tokens rather than credit them", async () => {
    const report = await read({
      wallets: [{ address: at(STRANGER), quantity: 7n }, { address: "Ae2tdPwUPEZ-not-shelley", quantity: 2n }],
    });
    expect(report.credited).toEqual([]);
    expect(report.unresolved.map((u) => u.reason).sort()).toEqual(["no-credential", "unknown-script"]);
    expect(sumOf(report.unresolved)).toBe(9n);
  });
});

describe("refusing inputs that could count a token twice or not at all", () => {
  const base = {
    asset: FADA,
    decoders: [syntheticDecoder],
    collateral: "gross" as const,
    exclude: [],
    ownScripts: [],
    holdersOf: async () => one(at(ALICE)),
  };
  const u = loan("a1", 10n);

  it("throws when the holder list and the outputs disagree, either way", async () => {
    const holders = (quantity: bigint) => [{ address: at(LOANS), quantity }];
    await expect(lookThrough({ ...base, holders: holders(11n), utxos: [u] })).rejects.toThrow("different moments");
    await expect(lookThrough({ ...base, holders: holders(10n), utxos: [] })).rejects.toThrow("different moments");
    await expect(lookThrough({ ...base, holders: [], utxos: [u] })).rejects.toThrow("different moments");
  });

  it("throws on an output listed twice, or at another script", async () => {
    await expect(lookThrough({ ...base, holders: [{ address: at(LOANS), quantity: 20n }], utxos: [u, u] })).rejects.toThrow("twice");
    await expect(lookThrough({ ...base, holders: [], utxos: [{ ...u, address: at(DEX) }] })).rejects.toThrow("not at a loan script");
  });

  it("throws when a key token's holders cannot be read", async () => {
    const failing = async () => Promise.reject(new Error("HTTP 500"));
    await expect(
      lookThrough({ ...base, holders: [{ address: at(LOANS), quantity: 10n }], utxos: [u], holdersOf: failing }),
    ).rejects.toThrow("HTTP 500");
  });

  it("throws on rules that contradict each other", async () => {
    await expect(read({}, { decoders: [syntheticDecoder, syntheticDecoder] })).rejects.toThrow("Two decoders");
    await expect(read({}, { ownScripts: [LOANS] })).rejects.toThrow("cannot both");
  });
});

describe("netting debt in the same asset", () => {
  it("takes debt off an owner's tokens across loans and addresses", async () => {
    const report = await read(
      {
        wallets: [{ address: at(ALICE, 5), quantity: 30n }],
        // The second loan holds no fADA (its collateral is something else) but owes ADA.
        loans: [loan("a1", 100n, { debt: 60n }), loan("a2", 0n, { debt: 50n })],
        keys: { a1: one(at(ALICE)), a2: one(at(ALICE)) },
      },
      { collateral: "net" },
    );
    expect(report.credited.reduce((acc, h) => acc + h.quantity, 0n)).toBe(20n);
    expect(report.excluded.every((e) => e.reason === "debt")).toBe(true);
    expect(sumOf(report.excluded)).toBe(110n);
    expect(report.uncoveredDebt).toEqual([]);
  });

  it("reports a loan whose debt is not known", async () => {
    const report = await read({ loans: [loan("a1", 10n)], keys: { a1: one(at(ALICE)) } }, { collateral: "net" });
    expect(report.unresolved).toMatchObject([{ reason: "unknown-debt", amount: 10n }]);
  });

  it("shows debt held apart from the deposits it paid for", async () => {
    const report = await read(
      { wallets: [{ address: at(ALICE), quantity: 100n }], loans: [loan("b1", 0n, { debt: 64n })], keys: { b1: one(at(BOB)) } },
      { collateral: "net" },
    );
    expect(credited(report)).toEqual(new Map([[at(ALICE), 100n]]));
    expect(report.uncoveredDebt).toEqual([{ owner: `0:${BOB.hash}`, amount: 64n }]);
  });
});

describe("leverage loops", () => {
  const UNIT = 1_000_000_000n;

  /** Deposit UNIT, borrow `ltv` percent of it, deposit that, `loops` times over. */
  function loop(ltv: bigint, loops: number) {
    const loans: ScriptUtxo[] = [];
    const keys: Record<string, AssetHolder[]> = {};
    let deposit = UNIT;
    for (let i = 0; i < loops; i++) {
      const debt = (deposit * ltv) / 100n;
      const name = i.toString(16).padStart(2, "0");
      loans.push(loan(name, deposit, { debt }));
      keys[name] = one(at(key(50 + (i % 3)))); // spread over three wallets
      deposit = debt;
    }
    return { world: { wallets: [{ address: at(ALICE), quantity: deposit }], loans, keys }, last: deposit };
  }
  const weight = (r: PositionReport) => r.credited.reduce((acc, h) => acc + h.quantity, 0n);

  it.each([[50n, 2], [75n, 4], [80n, 5], [90n, 10]])(
    "at %d%% loan-to-value, gross tends to %d times the capital; net stays at one",
    async (ltv, limit) => {
      const { world } = loop(ltv, 200);
      expect(Number(weight(await read(world))) / Number(UNIT)).toBeCloseTo(limit, 5);
      expect(weight(await read(world, { collateral: "net" }))).toBe(UNIT);
    },
  );

  it("never credits more than the capital when the loan script is excluded", async () => {
    const { world, last } = loop(80n, 5);
    const held = world.loans.reduce((acc, u) => acc + u.assets[0]!.quantity, 0n);
    const report = await read(
      { wallets: [...world.wallets, { address: at(LOANS), quantity: held }] },
      { exclude: [LOANS] },
    );
    expect(weight(report)).toBe(last);
    expect(last < UNIT).toBe(true);
  });
});

describe("from a source to rewards", () => {
  const utxo = loan("a1", 60n);
  const source = (loans: ScriptUtxo[]) =>
    lookThroughSource({
      asset: FADA,
      decoders: [syntheticDecoder],
      collateral: "gross",
      exclude: [DEX],
      ownScripts: [],
      holdersOf: async (asset) =>
        asset.policyId === KEYS
          ? one(at(ALICE))
          : [{ address: at(BOB), quantity: 40n }, { address: at(LOANS), quantity: 60n }, { address: at(DEX), quantity: 500n }],
      utxosAt: async (hash) => (hash === LOANS.hash ? loans : []),
    });
  const entry = (report: PositionReport, time: number, tolerance?: bigint) =>
    toSnapshotEntry(report, {
      time,
      asset: assetText(FADA),
      network: "preprod",
      exclude: [DEX],
      ...(tolerance !== undefined && { tolerance }),
    });

  it("gives entries that appendSnapshot, the file format and allocate take unchanged", async () => {
    const report = await source([utxo]).read();
    const file = appendSnapshot(appendSnapshot(null, entry(report, 1_000)), entry(report, 2_000));
    const back = snapshotsFromJson(snapshotFileToJson(file));
    const { allocations } = allocate({ budget: 1_000n, ...back });
    expect(allocations.map((a) => [a.beneficiary, a.amount])).toEqual([[ALICE, 600n], [BOB, 400n]]);
  });

  it("refuses unresolved units beyond the tolerance, and a report that does not add up", async () => {
    const report = await source([{ ...utxo, inlineDatum: undefined }]).read();
    expect(() => entry(report, 1_000)).toThrow("60 of 600 units have no established owner");
    expect(() => entry(report, 1_000, 59n)).toThrow("no established owner");
    expect(entry(report, 1_000, 60n).holders).toEqual([{ address: at(BOB), quantity: 40n }]);
    expect(() => entry({ ...report, unresolved: [] }, 1_000)).toThrow("accounts for 540 of 600");
  });

  it("keeps the payment credential a claim pays", () => {
    expect(paymentCredentialOf(at(ALICE, 9))).toEqual(ALICE);
  });
});
