import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { AssetHolder } from "../engine/snapshots.js";
import { type LoanDecoder, lookThrough, type ScriptUtxo } from "./lookthrough.js";

// REAL CHAIN DATA, of a stand-in. The fixture holds every FluidTokens Lending
// V4 loan that one ordinary token backed on Cardano mainnet at one moment,
// and who held each loan's borrower bond. V4 loans have the shape Whirlpool
// describes: an output of its own, named by an NFT, controlled by whoever
// holds another token. So this checks the resolver against real outputs and
// addresses. It says nothing about Whirlpool's format, and the collateral is
// not an fAsset.

type Json = {
  asset: { policyId: string; assetName: string };
  supply: string;
  loanScript: string;
  loanPolicy: string;
  borrowerBondPolicy: string;
  holders: { address: string; quantity: string }[];
  holdersLeftOut: { count: number; quantity: string };
  loans: (Omit<ScriptUtxo, "assets"> & { assets: { unit: string; quantity: string }[] })[];
  bonds: { assetName: string; address: string; quantity: string }[];
};
const data = JSON.parse(
  readFileSync(new URL("./fixtures/v4-loans.mainnet.json", import.meta.url), "utf-8"),
) as Json;

const utxos: ScriptUtxo[] = data.loans.map((u) => ({
  ...u,
  assets: u.assets.map((a) => ({ unit: a.unit, quantity: BigInt(a.quantity) })),
}));
const holders: AssetHolder[] = data.holders.map((h) => ({ address: h.address, quantity: BigInt(h.quantity) }));

/** A V4 loan's NFT and its borrower bond share one asset name. */
const v4Loans: LoanDecoder = {
  name: "FluidTokens Lending V4 loan",
  scripts: [data.loanScript],
  decode(utxo) {
    const names = utxo.assets.filter((a) => a.unit.startsWith(data.loanPolicy)).map((a) => a.unit.slice(56));
    return names.length === 1 ? { key: { policyId: data.borrowerBondPolicy, assetName: names[0]! } } : null;
  },
};
const rules = { asset: data.asset, decoders: [v4Loans], collateral: "gross" as const, exclude: [], ownScripts: [] };
const holdersOf = async ({ assetName }: { assetName: string }) =>
  data.bonds.filter((b) => b.assetName === assetName).map((b) => ({ address: b.address, quantity: BigInt(b.quantity) }));
const sum = (rows: { quantity: bigint }[]) => rows.reduce((acc, r) => acc + r.quantity, 0n);

describe("real mainnet loans (Lending V4, standing in for Whirlpool's)", () => {
  it("is a whole picture: with the holders left out, it adds up to the token's supply", () => {
    expect(sum(holders) + BigInt(data.holdersLeftOut.quantity)).toBe(BigInt(data.supply));
  });

  it("credits all 57 loans to their 9 borrowers, merged with what 8 of them hold directly", async () => {
    const report = await lookThrough({ ...rules, holders, utxos, holdersOf });
    expect(utxos).toHaveLength(57);
    expect(report.unresolved).toEqual([]);
    expect(report.excluded).toEqual([]);
    expect(report.credited).toHaveLength(9);
    expect(sum(report.credited)).toBe(sum(holders));

    // Recomputed apart from the resolver, owner by owner.
    const unit = `${data.asset.policyId}${data.asset.assetName}`;
    const loanAddresses = new Set(utxos.map((u) => u.address));
    let direct = 0;
    for (const { address, quantity } of report.credited) {
      const bonds = new Set(data.bonds.filter((b) => b.address === address).map((b) => `${data.loanPolicy}${b.assetName}`));
      const behindLoans = utxos
        .filter((u) => u.assets.some((a) => bonds.has(a.unit)))
        .flatMap((u) => u.assets.filter((a) => a.unit === unit));
      const held = holders.filter((h) => h.address === address && !loanAddresses.has(h.address));
      direct += held.length;
      expect(quantity).toBe(sum(behindLoans) + sum(held));
    }
    expect(direct).toBe(8);
  });

  it("notices when one real loan output is missing from the read", async () => {
    await expect(lookThrough({ ...rules, holders, utxos: utxos.slice(1), holdersOf })).rejects.toThrow("different moments");
  });
});
