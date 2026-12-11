// The claimed-leaf bitmap of a shard, as `on-chain/lib/engine/bits.ak` keeps
// it: bit `i` lives in byte `i / 8` under mask `0x80 >> (i % 8)`. Bitmaps are
// hex strings, as datums hold them.

/** A bitmap of `n` clear bits: ceil(n / 8) zero bytes. */
export function emptyBitmap(n: number): string {
  return "00".repeat(Math.ceil(n / 8));
}

function byteAt(bits: string, ix: number): number {
  const byte = Math.floor(ix / 8);
  if (!Number.isInteger(ix) || ix < 0 || byte * 2 >= bits.length) {
    throw new Error(`Bit ${ix} is outside a ${bits.length / 2}-byte bitmap`);
  }
  return parseInt(bits.slice(byte * 2, byte * 2 + 2), 16);
}

/** Is bit `ix` set? A bit beyond the bitmap never is. */
export function isClaimed(bits: string, ix: number): boolean {
  if (Number.isInteger(ix) && ix >= 0 && Math.floor(ix / 8) * 2 >= bits.length) return false;
  return (byteAt(bits, ix) & (0x80 >> ix % 8)) !== 0;
}

/** `bits` with bit `ix` set. */
export function setClaimed(bits: string, ix: number): string {
  const byte = Math.floor(ix / 8);
  const value = byteAt(bits, ix) | (0x80 >> ix % 8);
  return bits.slice(0, byte * 2) + value.toString(16).padStart(2, "0") + bits.slice(byte * 2 + 2);
}

/** How many of the first `n` bits are set. */
export function countClaimed(bits: string, n: number): number {
  let count = 0;
  for (let i = 0; i < n; i++) if (isClaimed(bits, i)) count++;
  return count;
}
