// A shard's claimed-leaf bitmap: bit i lives in byte i / 8 under mask
// 0x80 >> (i % 8), as in on-chain/lib/engine/bits.ak.

function byteAt(bitmap: string, byteIndex: number): number {
  const pair = bitmap.slice(byteIndex * 2, byteIndex * 2 + 2);
  return pair.length === 2 ? parseInt(pair, 16) : 0;
}

/** Whether leaf `index` has been claimed. */
export function isClaimed(bitmap: string, index: number): boolean {
  if (!Number.isInteger(index) || index < 0) return false;
  return (byteAt(bitmap, Math.floor(index / 8)) & (0x80 >> index % 8)) !== 0;
}

/** How many of the first `leaves` bits are set. */
export function countClaimed(bitmap: string, leaves: number): number {
  let count = 0;
  for (let i = 0; i < leaves; i++) if (isClaimed(bitmap, i)) count++;
  return count;
}
