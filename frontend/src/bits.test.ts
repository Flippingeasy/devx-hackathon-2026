import { describe, expect, it } from "vitest";

import { countClaimed, isClaimed } from "./bits";

// The bitmaps of on-chain/lib/engine/bits.ak's tests.
describe("claimed-leaf bitmap", () => {
  it("reads bits most significant first", () => {
    expect(isClaimed("8000", 0)).toBe(true);
    expect(isClaimed("0100", 7)).toBe(true);
    expect(isClaimed("0080", 8)).toBe(true);
    expect(isClaimed("0001", 15)).toBe(true);
    expect(isClaimed("8000", 1)).toBe(false);
  });

  it("keeps bits apart", () => {
    expect([0, 1, 2, 3].map((i) => isClaimed("600000", i))).toEqual([false, true, true, false]);
    expect(countClaimed("600000", 24)).toBe(2);
  });

  it("treats bits beyond the bitmap as clear", () => {
    expect(isClaimed("ff", 8)).toBe(false);
    expect(isClaimed("ff", -1)).toBe(false);
    expect(countClaimed("ff", 5)).toBe(5);
  });
});
