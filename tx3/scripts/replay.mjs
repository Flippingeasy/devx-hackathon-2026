// Replays the transactions of a devnet run through Aiken's simulator.
//
//   node scripts/replay.mjs <file>
//
// With TX3_KEEP naming a file, tests/devnet.test.ts appends every transaction
// its templates resolve to, with the devnet node's verdict. This reads them
// back in order, finds each one's inputs among the outputs of the accepted
// ones before it, and evaluates its scripts with `aiken tx simulate`: a
// second implementation of the Plutus machine and of the script context,
// independent of the node's.
//
// It fails unless Aiken agrees with the node on every transaction, and every
// script that passes stays within the execution budget its redeemer declares.
// The second matters because the devnet's node does not hold a script to that
// budget, and a public network's does.
//
// The file starts with `slots <POSIX ms of slot 0> <slot length in ms>`, then
// holds one `accepted <transaction CBOR hex>` or `refused <...>` per line.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { blake2b } from "@noble/hashes/blake2b";

// ------------------------------- just enough CBOR to slice a transaction

/** The head of the item at `pos`: major type, argument (null when indefinite), and where its content starts. */
function head(buf, pos) {
  const major = buf[pos] >> 5;
  const info = buf[pos] & 31;
  if (info < 24) return { major, arg: info, next: pos + 1 };
  if (info === 24) return { major, arg: buf[pos + 1], next: pos + 2 };
  if (info === 25) return { major, arg: buf.readUInt16BE(pos + 1), next: pos + 3 };
  if (info === 26) return { major, arg: buf.readUInt32BE(pos + 1), next: pos + 5 };
  if (info === 27) return { major, arg: Number(buf.readBigUInt64BE(pos + 1)), next: pos + 9 };
  if (info === 31) return { major, arg: null, next: pos + 1 };
  throw new Error(`malformed CBOR at byte ${pos}`);
}

/** Where the item at `pos` ends. */
function skip(buf, pos) {
  const { major, arg, next } = head(buf, pos);
  if (major === 0 || major === 1 || major === 7) return next;
  if (major === 6) return skip(buf, next);
  if (major === 2 || major === 3) {
    if (arg !== null) return next + arg;
  } else if (arg !== null) {
    let at = next;
    for (let i = 0; i < arg * (major === 5 ? 2 : 1); i++) at = skip(buf, at);
    return at;
  }
  let at = next;
  while (buf[at] !== 0xff) at = skip(buf, at);
  return at + 1;
}

/** The items of the array at `pos` (a set's tag is looked through), each as its bytes. */
function items(buf, pos) {
  let { major, arg, next } = head(buf, pos);
  if (major === 6) ({ major, arg, next } = head(buf, next));
  if (major !== 4) throw new Error(`expected an array at byte ${pos}`);
  const out = [];
  for (let i = 0; arg === null ? buf[next] !== 0xff : i < arg; i++) {
    const end = skip(buf, next);
    out.push(buf.subarray(next, end));
    next = end;
  }
  return out;
}

/** The entries of the map at `pos`, as [key bytes, value bytes]. */
function entries(buf, pos) {
  const { major, arg, next } = head(buf, pos);
  if (major !== 5) throw new Error(`expected a map at byte ${pos}`);
  const out = [];
  let at = next;
  for (let i = 0; arg === null ? buf[at] !== 0xff : i < arg; i++) {
    const mid = skip(buf, at);
    const end = skip(buf, mid);
    out.push([buf.subarray(at, mid), buf.subarray(mid, end)]);
    at = end;
  }
  return out;
}

/** The value under integer `key` of the map `buf`, as its bytes. */
const field = (buf, key) => entries(buf, 0).find(([k]) => head(k, 0).arg === key)?.[1];

const uint = (buf) => head(buf, 0).arg;

/** A CBOR array of items that are already encoded. */
function array(list) {
  if (list.length > 255) throw new Error("too many inputs");
  return Buffer.concat([Buffer.from(list.length < 24 ? [0x80 + list.length] : [0x98, list.length]), ...list]);
}

// ---------------------------------------------------------------- the replay

/** The execution budgets a transaction's redeemers declare, as [memory, steps]. */
function declaredBudgets(witnesses) {
  const redeemers = field(witnesses, 5);
  if (redeemers === undefined) return [];
  // Conway writes redeemers as a map from [tag, index] to [data, units]; before
  // it, as a list of [tag, index, data, units].
  const units =
    head(redeemers, 0).major === 5
      ? entries(redeemers, 0).map(([, value]) => items(value, 0)[1])
      : items(redeemers, 0).map((redeemer) => items(redeemer, 0)[3]);
  return units.map((u) => items(u, 0).map(uint));
}

function simulate(dir, n, tx, inputs, outputs, slots) {
  const files = { tx: join(dir, `tx-${n}`), in: join(dir, `in-${n}`), out: join(dir, `out-${n}`) };
  writeFileSync(files.tx, tx.toString("hex"));
  writeFileSync(files.in, array(inputs).toString("hex"));
  writeFileSync(files.out, array(outputs).toString("hex"));
  try {
    const stdout = execFileSync(
      "aiken",
      ["tx", "simulate", files.tx, files.in, files.out, "--zero-slot", "0", "--zero-time", slots.zeroTime, "--slot-length", slots.slotLength],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { accepted: true, units: JSON.parse(stdout).map((r) => [r.mem, r.cpu]) };
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("aiken is not on PATH");
    // Only a script that fails is a refusal. Anything else is a broken replay.
    if (!String(error.stderr).includes("failed script execution")) throw error;
    return { accepted: false, units: [] };
  }
}

const path = process.argv[2];
if (!path) {
  console.error("usage: node scripts/replay.mjs <file written by a test run with TX3_KEEP set>");
  process.exit(2);
}
const [first, ...lines] = readFileSync(path, "utf8").trim().split("\n");
const [marker, zeroTime, slotLength] = first.split(" ");
if (marker !== "slots") throw new Error(`${path} does not start with the devnet's slots`);

const dir = mkdtempSync(join(tmpdir(), "campaign-engine-replay-"));
/** Every output the chain holds or held, by `transaction id#index`. */
const chain = new Map();
let replayed = 0;
let failures = 0;

try {
  lines.forEach((line, n) => {
    const [verdict, hex] = line.split(" ");
    const tx = Buffer.from(hex, "hex");
    const [body, witnesses] = items(tx, 0);
    const id = Buffer.from(blake2b(body, { dkLen: 32 })).toString("hex");

    const budgets = declaredBudgets(witnesses);
    if (budgets.length > 0) {
      // A script sees the inputs a transaction spends and the ones it only reads.
      const inputs = [0, 18].flatMap((key) => {
        const set = field(body, key);
        return set === undefined ? [] : items(set, 0);
      });
      const outputs = inputs.map((input) => {
        const [txId, index] = items(input, 0);
        const ref = `${txId.subarray(2).toString("hex")}#${uint(index)}`;
        const output = chain.get(ref);
        if (output === undefined) throw new Error(`transaction ${n} spends ${ref}, which no earlier one made`);
        return output;
      });

      const result = simulate(dir, n, tx, inputs, outputs, { zeroTime, slotLength });
      const said = result.accepted ? "accepted" : "refused";
      const within = result.units.every(([mem, cpu]) => budgets.every(([maxMem, maxCpu]) => mem <= maxMem && cpu <= maxCpu));
      const ok = said === verdict && within;
      const used = result.units.map(([mem, cpu]) => `${mem} mem ${cpu} steps`).join(", ");
      const declared = budgets.map(([mem, cpu]) => `${mem} mem ${cpu} steps`).join(", ");
      console.log(
        `${ok ? "✓" : "✗"} ${id.slice(0, 12)} node ${verdict}, aiken ${said}` +
          (result.accepted ? `; used ${used}; declared ${declared}` : "") +
          (within ? "" : "; OVER THE DECLARED BUDGET"),
      );
      replayed++;
      if (!ok) failures++;
    }

    if (verdict === "accepted") {
      items(field(body, 1), 0).forEach((output, index) => chain.set(`${id}#${index}`, output));
    }
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(
  failures === 0
    ? `Aiken agrees with the devnet node on all ${replayed} script transactions, each within its declared budget.`
    : `${failures} of ${replayed} script transactions disagree or run over their declared budget.`,
);
process.exit(failures === 0 ? 0 : 1);
