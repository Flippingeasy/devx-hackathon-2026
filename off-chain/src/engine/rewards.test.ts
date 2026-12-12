import { describe, expect, it } from "vitest";

import { emptyBitmap, isClaimed, setClaimed } from "./bits.js";
import { verify } from "./merkle.js";
import {
  allocate,
  allocationsFromJson,
  allocationsToJson,
  buildEpoch,
  credentialKey,
  epochFromJson,
  epochToJson,
  shardSpecs,
  snapshotsFromJson,
  verifyEpoch,
} from "./rewards.js";

// Offline: allocation and epoch files are pure.
const cred = (n: number, kind: "key" | "script" = "key") =>
  ({ kind, hash: n.toString(16).padStart(2, "0").repeat(28) }) as const;
const A = cred(1);
const B = cred(2);
const C = cred(3);
const DAY = 86_400_000;
const T0 = 1_800_000_000_000;

describe("allocate", () => {
  it("splits strictly pro-rata to balance × time", () => {
    const { allocations, totalWeight } = allocate({
      budget: 1000n,
      start: T0,
      end: T0 + DAY,
      snapshots: [{ time: T0, balances: [{ credential: A, balance: 1n }, { credential: B, balance: 3n }] }],
    });
    expect(allocations).toEqual([
      { beneficiary: A, amount: 250n },
      { beneficiary: B, amount: 750n },
    ]);
    expect(totalWeight).toBe(4n * BigInt(DAY));
  });

  it("weighs each balance by how long it was held", () => {
    // A holds 100 all day; B holds 100 for the last quarter of it.
    const { allocations, balanceDays } = allocate({
      budget: 500n,
      start: T0,
      end: T0 + DAY,
      snapshots: [
        { time: T0, balances: [{ credential: A, balance: 100n }] },
        { time: T0 + (3 * DAY) / 4, balances: [{ credential: A, balance: 100n }, { credential: B, balance: 100n }] },
      ],
    });
    expect(allocations.map((a) => a.amount)).toEqual([400n, 100n]);
    expect(balanceDays).toBe("125.000");
  });

  it("counts only the epoch", () => {
    const { allocations } = allocate({
      budget: 100n,
      start: T0 + DAY,
      end: T0 + 2 * DAY,
      snapshots: [
        // Held from before the epoch: counts from its start.
        { time: T0, balances: [{ credential: A, balance: 10n }] },
        // Halfway through, B joins.
        { time: T0 + DAY + DAY / 2, balances: [{ credential: A, balance: 10n }, { credential: B, balance: 10n }] },
        // After the end: ignored.
        { time: T0 + 3 * DAY, balances: [{ credential: C, balance: 1_000n }] },
      ],
    });
    // A held 10 all epoch, B 10 for half of it: 2:1, so 66.7 and 33.3; the
    // unit left over goes to A, the larger position.
    expect(allocations).toEqual([
      { beneficiary: A, amount: 67n },
      { beneficiary: B, amount: 33n },
    ]);
  });

  it("gives the rounding remainder to the largest positions, deterministically", () => {
    // Three equal positions share 10: floors of 3 each, and the one unit left
    // goes to the first of the (equal) largest by credential, A.
    const three = (order: (typeof A)[]) =>
      allocate({
        budget: 10n,
        start: T0,
        end: T0 + DAY,
        snapshots: [{ time: T0, balances: order.map((credential) => ({ credential, balance: 1n })) }],
      }).allocations;
    expect(three([C, A, B]).map((a) => a.amount)).toEqual([4n, 3n, 3n]);
    expect(three([C, A, B]).map((a) => credentialKey(a.beneficiary))).toEqual([A, B, C].map(credentialKey));
    // The input order does not matter.
    expect(three([B, C, A])).toEqual(three([C, A, B]));

    // 9 over weights 3, 2, 2, 1 floors to 3, 2, 2, 1 (from 3.375, 2.25, 2.25,
    // 1.125): the unit left goes to the largest position, not the largest
    // fraction.
    const four = allocate({
      budget: 9n,
      start: T0,
      end: T0 + DAY,
      snapshots: [
        {
          time: T0,
          balances: [
            { credential: cred(4), balance: 1n },
            { credential: cred(3), balance: 2n },
            { credential: cred(2), balance: 2n },
            { credential: cred(1), balance: 3n },
          ],
        },
      ],
    }).allocations;
    expect(four.map((a) => a.amount)).toEqual([4n, 2n, 2n, 1n]);
    expect(four.reduce((acc, a) => acc + a.amount, 0n)).toBe(9n);
  });

  it("is split-neutral: splitting a position moves only rounding", () => {
    const whole = allocate({
      budget: 1_000_003n,
      start: T0,
      end: T0 + DAY,
      snapshots: [{ time: T0, balances: [{ credential: A, balance: 700n }, { credential: B, balance: 300n }] }],
    }).allocations;
    const split = allocate({
      budget: 1_000_003n,
      start: T0,
      end: T0 + DAY,
      snapshots: [
        {
          time: T0,
          balances: [
            { credential: cred(10), balance: 400n },
            { credential: cred(11), balance: 300n },
            { credential: B, balance: 300n },
          ],
        },
      ],
    }).allocations;
    const amountOf = (list: typeof whole, c: { hash: string }) =>
      list.find((a) => a.beneficiary.hash === c.hash)?.amount ?? 0n;
    const splitA = amountOf(split, cred(10)) + amountOf(split, cred(11));
    const diff = splitA - amountOf(whole, A);
    expect(diff >= -2n && diff <= 2n).toBe(true);
    expect(amountOf(split, B) - amountOf(whole, B) <= 2n).toBe(true);
  });

  it("bounds what a split can move: at most one unit per wallet, for any positions", () => {
    // Floors are superadditive: k pieces of a position floor to no more than
    // the whole does, and to no less than that minus k - 1. The remainder then
    // adds at most one unit to any position, and a position that took none
    // whole ranks behind as many others in pieces. So k pieces together get
    // at most k - 1 units more than the whole and at most k fewer, and nobody
    // else's reward moves by more than its one remainder unit. The generator
    // is seeded, so a failure names a round that can be run again.
    type Position = { credential: typeof A; first: bigint; second: bigint };
    let state = 0x9e3779b9;
    const below = (n: number) => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state % n;
    };
    const failures: string[] = [];
    for (let round = 0; round < 500; round++) {
      const k = 2 + below(7);
      const mid = T0 + 1 + below(DAY - 1);
      const others: Position[] = Array.from({ length: 1 + below(10) }, (_, i) => ({
        credential: cred(100 + i),
        first: BigInt(below(1_000_000)),
        second: BigInt(1 + below(1_000_000)),
      }));
      const pieces: Position[] = Array.from({ length: k }, (_, i) => ({
        credential: cred(200 + i),
        first: BigInt(1 + below(500_000)),
        second: BigInt(below(500_000)),
      }));
      const whole: Position = {
        credential: A,
        first: pieces.reduce((acc, p) => acc + p.first, 0n),
        second: pieces.reduce((acc, p) => acc + p.second, 0n),
      };
      // Small budgets too, where the remainder is most of what is paid.
      const budget = BigInt(1 + below(round % 5 === 0 ? 40 : 2_000_000_000));
      const run = (positions: Position[]) =>
        allocate({
          budget,
          start: T0,
          end: T0 + DAY,
          snapshots: [
            { time: T0, balances: positions.map((p) => ({ credential: p.credential, balance: p.first })) },
            { time: mid, balances: positions.map((p) => ({ credential: p.credential, balance: p.second })) },
          ],
        }).allocations;
      const together = run([whole, ...others]);
      const apart = run([...pieces, ...others]);
      const amountOf = (list: typeof together, c: { hash: string }) =>
        list.find((a) => a.beneficiary.hash === c.hash)?.amount ?? 0n;
      const paid = (list: typeof together) => list.reduce((acc, a) => acc + a.amount, 0n);
      const moved = pieces.reduce((acc, p) => acc + amountOf(apart, p.credential), 0n) - amountOf(together, A);
      if (moved > BigInt(k - 1) || moved < -BigInt(k)) failures.push(`round ${round}: ${k} wallets moved ${moved}`);
      for (const other of others) {
        const shift = amountOf(apart, other.credential) - amountOf(together, other.credential);
        if (shift > 1n || shift < -1n) failures.push(`round ${round}: a bystander moved ${shift}`);
      }
      if (paid(together) !== budget || paid(apart) !== budget) {
        failures.push(`round ${round}: the budget is not paid out exactly`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("reaches that bound: five wallets can gain four units, and no more", () => {
    // 1,515 over one position of 1,000 and ten of 1: the floors are 1,500 and
    // ten times 1, and the five units left go to the five largest positions.
    // Whole, the large position takes one of them. In five pieces of 200,
    // each floors to exactly 300 and each takes one: four units more, of a
    // reward asset's smallest unit, which is the most five wallets can gain.
    const small = Array.from({ length: 10 }, (_, i) => ({ credential: cred(100 + i), balance: 1n }));
    const run = (large: { credential: typeof A; balance: bigint }[]) =>
      allocate({
        budget: 1_515n,
        start: T0,
        end: T0 + DAY,
        snapshots: [{ time: T0, balances: [...large, ...small] }],
      }).allocations;
    const amounts = (list: ReturnType<typeof run>, from: number, to: number) =>
      list.filter((a) => a.beneficiary.hash >= cred(from).hash && a.beneficiary.hash <= cred(to).hash);
    const total = (list: ReturnType<typeof run>) => list.reduce((acc, a) => acc + a.amount, 0n);
    const whole = run([{ credential: A, balance: 1_000n }]);
    const pieces = run(Array.from({ length: 5 }, (_, i) => ({ credential: cred(200 + i), balance: 200n })));
    expect(total(amounts(whole, 1, 1))).toBe(1_501n);
    expect(total(amounts(pieces, 200, 204))).toBe(1_505n);
    expect(total(whole)).toBe(1_515n);
    expect(total(pieces)).toBe(1_515n);
  });

  it("groups addresses by payment credential and honours exclusions", () => {
    const { allocations } = allocate({
      budget: 90n,
      start: T0,
      end: T0 + DAY,
      exclude: [C],
      snapshots: [
        {
          time: T0,
          balances: [
            { credential: A, balance: 1n },
            { credential: A, balance: 1n },
            { credential: B, balance: 1n },
            { credential: C, balance: 1_000n },
          ],
        },
      ],
    });
    expect(allocations).toEqual([
      { beneficiary: A, amount: 60n },
      { beneficiary: B, amount: 30n },
    ]);
  });

  it("refuses an empty or malformed epoch", () => {
    expect(() => allocate({ budget: 1n, start: T0, end: T0 + 1, snapshots: [] })).toThrow(/No qualifying/);
    expect(() => allocate({ budget: 0n, start: T0, end: T0 + 1, snapshots: [] })).toThrow(/positive/);
    expect(() => allocate({ budget: 1n, start: T0, end: T0, snapshots: [] })).toThrow(/end after/);
  });
});

describe("epoch files", () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      beneficiary: { kind: "key" as const, hash: i.toString(16).padStart(56, "0") },
      amount: BigInt(i + 1),
    }));

  it("shards the rewards and numbers each shard's leaves from 0", () => {
    const epoch = buildEpoch({ campaign: "0f".repeat(28), epoch: 2, allocations: many(10), maxLeaves: 4 });
    expect(epoch.shards.map((s) => s.leaves.length)).toEqual([4, 4, 2]);
    expect(epoch.shards.map((s) => s.leaves.map((l) => l.index))).toEqual([
      [0, 1, 2, 3],
      [0, 1, 2, 3],
      [0, 1],
    ]);
    expect(epoch.total).toBe(55n);
    for (const shard of epoch.shards) {
      for (const leaf of shard.leaves) expect(verify(shard.root, shard.total, leaf, leaf.proof)).toBe(true);
    }
    expect(shardSpecs(epoch)).toEqual(
      epoch.shards.map((s) => ({ root: s.root, total: s.total, leaves: s.leaves.length })),
    );
    expect(verifyEpoch(epoch)).toMatchObject({ ok: true, problems: [] });
  });

  it("fills shards up to 2,048 leaves and refuses more than 16 shards", () => {
    const epoch = buildEpoch({ campaign: "0f".repeat(28), epoch: 0, allocations: many(2049) });
    expect(epoch.shards.map((s) => s.leaves.length)).toEqual([2048, 1]);
    expect(() => buildEpoch({ campaign: "0f".repeat(28), epoch: 0, allocations: many(17), maxLeaves: 1 })).toThrow(
      /at most 16/,
    );
  });

  it("survives JSON and is caught when tampered with", () => {
    const epoch = buildEpoch({
      campaign: "0f".repeat(28),
      epoch: 1,
      allocations: many(5),
      period: { start: T0, end: T0 + DAY },
      balanceDays: "12.500",
    });
    const read = epochFromJson(epochToJson(epoch));
    expect(read).toEqual(epoch);
    expect(verifyEpoch(read).ok).toBe(true);

    const inflated = epochFromJson(epochToJson(epoch));
    inflated.shards[0]!.leaves[2]!.amount += 1n;
    const check = verifyEpoch(inflated);
    expect(check.ok).toBe(false);
    expect(check.problems.join("\n")).toMatch(/root .* != recomputed/);
    expect(check.problems.join("\n")).toMatch(/proof of leaf 2 does not verify/);

    const wrongTotal = epochFromJson(epochToJson(epoch));
    wrongTotal.shards[0]!.total = 1n;
    expect(verifyEpoch(wrongTotal).ok).toBe(false);
  });

  it("reads allocations and snapshots files", () => {
    const result = allocate({
      budget: 10n,
      start: T0,
      end: T0 + DAY,
      snapshots: [{ time: T0, balances: [{ credential: A, balance: 1n }, { credential: B, balance: 1n }] }],
    });
    const text = allocationsToJson({ ...result, period: { start: T0, end: T0 + DAY } });
    expect(allocationsFromJson(text)).toEqual({
      allocations: result.allocations,
      period: { start: T0, end: T0 + DAY },
      balanceDays: result.balanceDays,
    });
    expect(allocationsFromJson(JSON.stringify([{ beneficiary: A, amount: "5" }])).allocations).toEqual([
      { beneficiary: A, amount: 5n },
    ]);
    const snapshots = snapshotsFromJson(
      JSON.stringify({
        start: T0,
        end: T0 + DAY,
        budget: "1000",
        snapshots: [{ time: T0, balances: [{ credential: A, balance: "7" }] }],
      }),
    );
    expect(snapshots).toEqual({
      start: T0,
      end: T0 + DAY,
      budget: 1000n,
      exclude: [],
      snapshots: [{ time: T0, balances: [{ credential: A, balance: 7n }] }],
    });
  });
});

describe("claimed bitmap", () => {
  it("matches bits.ak: MSB-first within each byte", () => {
    expect(emptyBitmap(1)).toBe("00");
    expect(emptyBitmap(9)).toBe("0000");
    expect(emptyBitmap(2048)).toHaveLength(512);
    expect(setClaimed(emptyBitmap(16), 0)).toBe("8000");
    expect(setClaimed(emptyBitmap(16), 7)).toBe("0100");
    expect(setClaimed(emptyBitmap(16), 8)).toBe("0080");
    expect(setClaimed(emptyBitmap(16), 15)).toBe("0001");
    const bits = setClaimed(setClaimed(emptyBitmap(24), 1), 2);
    expect(bits).toBe("600000");
    expect(isClaimed(bits, 1) && isClaimed(bits, 2) && !isClaimed(bits, 0)).toBe(true);
    // Beyond the bitmap nothing is claimed; nothing can be set there either.
    expect(isClaimed(bits, 24)).toBe(false);
    expect(isClaimed(bits, 2048)).toBe(false);
    expect(() => setClaimed(bits, 24)).toThrow(/outside/);
    expect(() => isClaimed(bits, -1)).toThrow(/outside/);
  });
});
