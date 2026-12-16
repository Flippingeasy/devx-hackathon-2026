import { describe, expect, it } from "vitest";

import { emptyBitmap, isClaimed, setClaimed } from "./bits.js";
import { verify } from "./merkle.js";
import {
  allocate,
  allocationsFromJson,
  allocationsToJson,
  buildEpoch,
  checkAgainstCampaign,
  credentialKey,
  epochFromJson,
  epochToJson,
  extraShards,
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

  it("drops holders below the minimum reward and splits the budget again among the rest", () => {
    const split = (budget: bigint, balances: bigint[], minReward?: bigint) =>
      allocate({
        budget,
        start: T0,
        end: T0 + DAY,
        snapshots: [{ time: T0, balances: balances.map((balance, i) => ({ credential: cred(i + 1), balance })) }],
        ...(minReward !== undefined && { minReward }),
      });
    const amounts = (r: ReturnType<typeof split>) => r.allocations.map((a) => [a.beneficiary.hash.slice(0, 2), a.amount]);
    // 10 of 100 is below 20, and 90 is shared by the other two.
    const one = split(90n, [10n, 30n, 60n], 10n);
    expect(amounts(one)).toEqual([["02", 30n], ["03", 60n]]);
    expect(one.belowMinimum).toBe(1);
    // No minimum, and a minimum everyone reaches, change nothing.
    expect(split(100n, [10n, 30n, 60n], 10n).allocations).toEqual(split(100n, [10n, 30n, 60n]).allocations);
    expect(split(100n, [10n, 30n, 60n]).belowMinimum).toBe(0);
    // Those who are dropped leave more for the rest, and nobody falls below in the second pass.
    expect(amounts(split(100n, [9n, 9n, 41n, 41n], 10n))).toEqual([["03", 50n], ["04", 50n]]);
    // Equal holders are dropped together, though a rounding unit would lift one of them.
    const tied = split(101n, [1n, 1n], 51n);
    expect(tied).toMatchObject({ allocations: [], belowMinimum: 2 });
    // Nobody qualifies: nothing to post, and nobody gets the whole budget by default.
    expect(split(100n, [1n, 1n, 1n], 34n)).toMatchObject({ allocations: [], belowMinimum: 3 });
    expect(split(100n, [1n, 1n, 1n], 33n).allocations.map((a) => a.amount)).toEqual([34n, 33n, 33n]);
    // One holder alone gets it all, or nothing when the budget itself is below the minimum.
    expect(amounts(split(100n, [5n], 100n))).toEqual([["01", 100n]]);
    expect(split(99n, [5n], 100n).allocations).toEqual([]);
    expect(() => split(100n, [1n], -1n)).toThrow(/negative/);
  });

  it("keeps the budget whole and everyone at the minimum or above, whatever the positions", () => {
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    for (let round = 0; round < 200; round++) {
      const balances = Array.from({ length: 1 + next(40) }, (_, i) => ({
        credential: cred(i + 1),
        balance: BigInt(1 + next(round % 2 === 0 ? 1_000 : 5)),
      }));
      const budget = BigInt(1 + next(100_000));
      const minReward = BigInt(next(5_000));
      const run = (snapshot: typeof balances) =>
        allocate({ budget, start: T0, end: T0 + DAY, snapshots: [{ time: T0, balances: snapshot }], minReward });
      const result = run(balances);
      // The order of the snapshot does not matter.
      expect(run([...balances].reverse())).toEqual(result);
      const paid = new Map(result.allocations.map((a) => [a.beneficiary.hash, a.amount]));
      if (paid.size === 0) continue;
      expect([...paid.values()].reduce((a, b) => a + b, 0n)).toBe(budget);
      expect([...paid.values()].every((a) => a >= minReward)).toBe(true);
      // Whoever is paid holds at least as much as whoever is not.
      const least = balances.filter((b) => paid.has(b.credential.hash)).map((b) => b.balance);
      const dropped = balances.filter((b) => !paid.has(b.credential.hash)).map((b) => b.balance);
      if (minReward > 0n && dropped.length > 0) {
        expect(dropped.every((d) => least.every((k) => d < k))).toBe(true);
      }
    }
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

  it("counts the shards an epoch has beyond what its leaves need, a problem when they pay bounties", () => {
    expect(extraShards([10])).toBe(0);
    expect(extraShards([2048, 1])).toBe(0);
    expect(extraShards([1024, 1024])).toBe(1);
    expect(extraShards([4, 4, 2])).toBe(2);
    expect(extraShards(Array(16).fill(2048))).toBe(0);
    const split = buildEpoch({ campaign: "0f".repeat(28), epoch: 0, allocations: many(10), maxLeaves: 4 });
    expect(verifyEpoch(split).ok).toBe(true);
    const rules = { bounty: 1n, bountyBatch: 4, minLeaf: 1n };
    expect(checkAgainstCampaign(split, rules)).toEqual({
      problems: ["3 shards, 2 more than the leaves need: each offers bounties of its own"],
      shards: [0, 1, 2],
    });
    expect(checkAgainstCampaign(split, { ...rules, bounty: 0n }).problems).toEqual([]);
    const whole = buildEpoch({ campaign: "0f".repeat(28), epoch: 0, allocations: many(10) });
    expect(checkAgainstCampaign(whole, rules)).toEqual({ problems: [], shards: [] });
    // Shards of less than a batch, and leaves below the minimum: amounts run from 1 to 10.
    expect(checkAgainstCampaign(split, { ...rules, bountyBatch: 5 }).problems.slice(1)).toEqual([
      "shard 0 has 4 leaves, fewer than the bounty's batch of 5",
      "shard 1 has 4 leaves, fewer than the bounty's batch of 5",
    ]);
    expect(checkAgainstCampaign(split, { bounty: 0n, bountyBatch: 1, minLeaf: 6n })).toEqual({
      problems: ["shard 0: 4 leaf(s) below the campaign's minimum of 6", "shard 1: 1 leaf(s) below the campaign's minimum of 6"],
      shards: [0, 1],
    });
  });

  it("cuts an epoch so that only its last shard can be short", () => {
    for (const n of [1, 2047, 2048, 2049, 4096, 5000]) {
      const sizes = buildEpoch({ campaign: "0f".repeat(28), epoch: 0, allocations: many(n) }).shards.map((s) => s.leaves.length);
      expect(sizes.slice(0, -1).every((size) => size === 2048)).toBe(true);
      expect(extraShards(sizes)).toBe(0);
    }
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
