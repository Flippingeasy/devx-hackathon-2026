//// Claimed-leaf bitmap. Bit `i` lives in byte `i / 8` under mask
//// `0x80 >> (i % 8)`, the same order as the standard library's `test_bit`.

use aiken/math
use aiken/primitive/bytearray

/// A bitmap of `n` clear bits: ceil(n / 8) zero bytes.
pub fn empty(n: Int) -> ByteArray {
  bytearray.from_int_big_endian(0, ( n + 7 ) / 8)
}

pub fn is_set(bits: ByteArray, ix: Int) -> Bool {
  bytearray.test_bit(bits, ix)
}

/// Set bit `ix`, which the caller has checked is clear.
pub fn set(bits: ByteArray, ix: Int) -> ByteArray {
  let byte_ix = ix / 8
  let byte = bytearray.at(bits, byte_ix)
  let mask = math.pow2(7 - ix % 8)
  bytearray.concat(
    bytearray.take(bits, byte_ix),
    bytearray.push(bytearray.drop(bits, byte_ix + 1), byte + mask),
  )
}

test empty_sizes() {
  bytearray.length(empty(1)) == 1 && bytearray.length(empty(8)) == 1 && bytearray.length(
    empty(9),
  ) == 2 && bytearray.length(empty(2048)) == 256 && empty(16) == #"0000"
}

test set_uses_msb_first_order() {
  set(empty(16), 0) == #"8000" && set(empty(16), 7) == #"0100" && set(
    empty(16),
    8,
  ) == #"0080" && set(empty(16), 15) == #"0001"
}

test set_then_test() {
  let bits = empty(20) |> set(3) |> set(17) |> set(9)
  is_set(bits, 3) && is_set(bits, 17) && is_set(bits, 9) && !is_set(bits, 0) && !is_set(
    bits,
    4,
  ) && !is_set(bits, 19) && bytearray.length(bits) == 3
}

test set_keeps_other_bits() {
  let bits = empty(24) |> set(1) |> set(2)
  bits == #"600000"
}
