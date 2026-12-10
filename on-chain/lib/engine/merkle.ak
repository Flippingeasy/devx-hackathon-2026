//// Merkle sum tree: every node binds both children's hashes *and* sums, so a
//// root commits to the total of its leaves. Byte formats are fixed-width and
//// big-endian; see `spec/campaign-engine.md` ("Merkle sum tree").
////
////   leaf = blake2b_256(#00 ‖ u32(index) ‖ cred(beneficiary) ‖ u64(amount))
////   node = blake2b_256(#01 ‖ left_hash ‖ u64(left_sum) ‖ right_hash ‖ u64(right_sum))

use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/fuzz
use aiken/primitive/bytearray
use cardano/address.{Credential, Script, VerificationKey}
use engine/types.{ProofStep}

/// 29 bytes: `#00 ‖ key_hash` or `#01 ‖ script_hash`.
pub fn credential_bytes(credential: Credential) -> ByteArray {
  when credential is {
    VerificationKey(hash) -> {
      expect bytearray.length(hash) == 28
      bytearray.push(hash, 0)
    }
    Script(hash) -> {
      expect bytearray.length(hash) == 28
      bytearray.push(hash, 1)
    }
  }
}

/// Hash of one leaf. The fixed-width encodings fail (and so reject the
/// transaction) for a negative index or amount, or one too large to fit.
pub fn leaf_hash(index: Int, beneficiary: Credential, amount: Int) -> ByteArray {
  #"00"
    |> bytearray.concat(bytearray.from_int_big_endian(index, 4))
    |> bytearray.concat(credential_bytes(beneficiary))
    |> bytearray.concat(bytearray.from_int_big_endian(amount, 8))
    |> blake2b_256
}

/// Hash of an inner node from its two children.
pub fn node_hash(
  left_hash: ByteArray,
  left_sum: Int,
  right_hash: ByteArray,
  right_sum: Int,
) -> ByteArray {
  #"01"
    |> bytearray.concat(left_hash)
    |> bytearray.concat(bytearray.from_int_big_endian(left_sum, 8))
    |> bytearray.concat(right_hash)
    |> bytearray.concat(bytearray.from_int_big_endian(right_sum, 8))
    |> blake2b_256
}

/// Fold a proof from `(hash, sum)` up to the root commitment. Every sibling
/// hash must be 32 bytes and every sibling sum non-negative, so a proof can
/// only re-derive the bytes the operator actually hashed.
pub fn fold_proof(
  hash: ByteArray,
  sum: Int,
  proof: List<ProofStep>,
) -> (ByteArray, Int) {
  when proof is {
    [] -> (hash, sum)
    [step, ..rest] -> {
      expect bytearray.length(step.hash) == 32
      expect step.sum >= 0
      if step.left {
        fold_proof(
          node_hash(step.hash, step.sum, hash, sum),
          step.sum + sum,
          rest,
        )
      } else {
        fold_proof(
          node_hash(hash, sum, step.hash, step.sum),
          sum + step.sum,
          rest,
        )
      }
    }
  }
}

/// Does `(index, beneficiary, amount)` sit under the commitment `(root, total)`?
pub fn verify(
  root: ByteArray,
  total: Int,
  index: Int,
  beneficiary: Credential,
  amount: Int,
  proof: List<ProofStep>,
) -> Bool {
  let (hash, sum) = fold_proof(
    leaf_hash(index, beneficiary, amount),
    amount,
    proof,
  )
  hash == root && sum == total
}

// ------------------------------------------------------------------------------
// Tree building. Used by the tests; the validators never call it, so it is not
// compiled into any script. The off-chain builder in TypeScript mirrors it.
// ------------------------------------------------------------------------------

pub type Leaf {
  index: Int,
  beneficiary: Credential,
  amount: Int,
}

/// The bottom level: one `(hash, sum)` per leaf, in the order given.
pub fn leaf_level(leaves: List<Leaf>) -> List<(ByteArray, Int)> {
  list.map(
    leaves,
    fn(leaf) {
      (leaf_hash(leaf.index, leaf.beneficiary, leaf.amount), leaf.amount)
    },
  )
}

/// Hash adjacent pairs; an odd node at the end is carried up unchanged.
pub fn next_level(level: List<(ByteArray, Int)>) -> List<(ByteArray, Int)> {
  when level is {
    [] -> []
    [single] -> [single]
    [(lh, ls), (rh, rs), ..rest] ->
      [(node_hash(lh, ls, rh, rs), ls + rs), ..next_level(rest)]
  }
}

/// The root commitment `(hash, total)` of a non-empty level.
pub fn root_of(level: List<(ByteArray, Int)>) -> (ByteArray, Int) {
  when level is {
    [] -> fail @"empty tree"
    [only] -> only
    _ -> root_of(next_level(level))
  }
}

/// The proof for the node at `position` of `level`.
pub fn proof_of(level: List<(ByteArray, Int)>, position: Int) -> List<ProofStep> {
  when level is {
    [] -> fail @"empty tree"
    [_] -> []
    _ -> {
      let sibling = if position % 2 == 0 {
        position + 1
      } else {
        position - 1
      }
      let step = when list.at(level, sibling) is {
        Some((hash, sum)) -> [ProofStep { hash, sum, left: position % 2 == 1 }]
        None -> []
      }
      list.concat(step, proof_of(next_level(level), position / 2))
    }
  }
}

// ------------------------------------------------------------------------------
// Tests
// ------------------------------------------------------------------------------

const alice =
  VerificationKey(#"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1")

const bob =
  VerificationKey(#"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2")

const carol =
  Script(#"c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3")

fn sample() -> List<Leaf> {
  [
    Leaf { index: 0, beneficiary: alice, amount: 300 },
    Leaf { index: 1, beneficiary: bob, amount: 200 },
    Leaf { index: 2, beneficiary: carol, amount: 500 },
    Leaf { index: 3, beneficiary: alice, amount: 7 },
    Leaf { index: 4, beneficiary: bob, amount: 1 },
  ]
}

/// Every leaf of `leaves` verifies against the root, and the root's total is
/// the sum of the amounts.
fn all_verify(leaves: List<Leaf>) -> Bool {
  let level = leaf_level(leaves)
  let (root, total) = root_of(level)
  let expected_total = list.foldl(
    leaves,
    0,
    fn(leaf, acc) { acc + leaf.amount },
  )
  total == expected_total && list.indexed_foldr(
    leaves,
    True,
    fn(position, leaf, ok) {
      ok && verify(
        root,
        total,
        leaf.index,
        leaf.beneficiary,
        leaf.amount,
        proof_of(level, position),
      )
    },
  )
}

test credential_bytes_are_29_bytes() {
  bytearray.length(credential_bytes(alice)) == 29 && bytearray.length(
    credential_bytes(carol),
  ) == 29 && credential_bytes(alice) != credential_bytes(
    Script(#"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"),
  )
}

test one_leaf_tree_is_its_leaf() {
  let leaves = [Leaf { index: 0, beneficiary: alice, amount: 42 }]
  let (root, total) = root_of(leaf_level(leaves))
  root == leaf_hash(0, alice, 42) && total == 42 && verify(
    root,
    total,
    0,
    alice,
    42,
    [],
  )
}

test every_leaf_of_an_odd_tree_verifies() {
  all_verify(sample())
}

test every_leaf_of_an_even_tree_verifies() {
  all_verify(list.take(sample(), 4))
}

test trees_of_every_size_up_to_33_verify() {
  let sizes = list.range(1, 33)
  list.all(
    sizes,
    fn(n) {
      let leaves = list.map(
        list.range(0, n - 1),
        fn(i) {
          Leaf {
            index: i,
            beneficiary: if i % 2 == 0 {
              alice
            } else {
              carol
            },
            amount: i * 1_000 + 1,
          }
        },
      )
      all_verify(leaves)
    },
  )
}

test inflated_amount_fails() {
  let level = leaf_level(sample())
  let (root, total) = root_of(level)
  !verify(root, total, 0, alice, 301, proof_of(level, 0))
}

test wrong_beneficiary_fails() {
  let level = leaf_level(sample())
  let (root, total) = root_of(level)
  !verify(root, total, 0, bob, 300, proof_of(level, 0))
}

test wrong_index_fails() {
  let level = leaf_level(sample())
  let (root, total) = root_of(level)
  !verify(root, total, 1, alice, 300, proof_of(level, 0))
}

test proof_of_another_leaf_fails() {
  let level = leaf_level(sample())
  let (root, total) = root_of(level)
  !verify(root, total, 0, alice, 300, proof_of(level, 1))
}

test tampered_sibling_sum_fails() {
  let level = leaf_level(sample())
  let (root, total) = root_of(level)
  expect [first, ..rest] = proof_of(level, 0)
  let forged = [ProofStep { ..first, sum: first.sum - 100 }, ..rest]
  // Lowering a sibling's sum to make room for a bigger leaf breaks the hash.
  !verify(root, total, 0, alice, 400, forged)
}

test negative_sibling_sum_is_rejected() fail {
  let level = leaf_level(sample())
  let (root, total) = root_of(level)
  expect [first, ..rest] = proof_of(level, 0)
  verify(root, total, 0, alice, 300, [ProofStep { ..first, sum: -1 }, ..rest])
}

test short_sibling_hash_is_rejected() fail {
  let level = leaf_level(sample())
  let (root, total) = root_of(level)
  expect [first, ..rest] = proof_of(level, 0)
  verify(
    root,
    total,
    0,
    alice,
    300,
    [ProofStep { ..first, hash: bytearray.drop(first.hash, 1) }, ..rest],
  )
}

// The off-chain builder (`off-chain/src/engine/merkle.ts`) computes this root
// for the same five leaves; its unit tests assert the same value.
test ts_vector_matches() {
  root_of(leaf_level(sample())) == (
    #"681b0bcb2d9dca56b7bb4e0c7e7cec9508534df3465506476fc499b095b8114c",
    1008,
  )
}

test amount_above_u64_is_rejected() fail {
  leaf_hash(0, alice, 18_446_744_073_709_551_616) != #""
}

test negative_amount_is_rejected() fail {
  leaf_hash(0, alice, -1) != #""
}

// ------------------------------------------------------------------------------
// Properties, over random trees
// ------------------------------------------------------------------------------

/// A tree of 1 to 40 leaves with random beneficiaries and amounts.
pub fn any_leaves(max: Int) -> Fuzzer<List<Leaf>> {
  fuzz.list_between(
    fuzz.both(fuzz.bytearray_fixed(28), fuzz.int_between(1, 1_000_000_000_000)),
    1,
    max,
  )
    |> fuzz.map(
        fn(entries) {
          list.indexed_map(
            entries,
            fn(i, entry) {
              let (hash, amount) = entry
              Leaf {
                index: i,
                beneficiary: if amount % 2 == 0 {
                  VerificationKey(hash)
                } else {
                  Script(hash)
                },
                amount,
              }
            },
          )
        },
      )
}

/// A random tree and the position of one of its leaves.
pub fn leaves_and_position(max: Int) -> Fuzzer<(List<Leaf>, Int)> {
  any_leaves(max)
    |> fuzz.and_then(
        fn(leaves) {
          fuzz.int_between(0, list.length(leaves) - 1)
            |> fuzz.map(fn(position) { (leaves, position) })
        },
      )
}

test prop_every_leaf_verifies_and_the_root_is_the_sum(leaves via any_leaves(40)) {
  all_verify(leaves)
}

test prop_a_leaf_never_verifies_for_a_larger_amount(
  sample via leaves_and_position(40),
) {
  let (leaves, position) = sample
  let level = leaf_level(leaves)
  let (root, total) = root_of(level)
  expect Some(leaf) = list.at(leaves, position)
  !verify(
    root,
    total,
    leaf.index,
    leaf.beneficiary,
    leaf.amount + 1,
    proof_of(level, position),
  )
}

test prop_a_leaf_never_verifies_under_another_index(
  sample via leaves_and_position(40),
) {
  let (leaves, position) = sample
  let level = leaf_level(leaves)
  let (root, total) = root_of(level)
  expect Some(leaf) = list.at(leaves, position)
  !verify(
    root,
    total,
    leaf.index + 1,
    leaf.beneficiary,
    leaf.amount,
    proof_of(level, position),
  )
}

test prop_a_changed_sibling_sum_never_verifies(
  sample via leaves_and_position(40),
) {
  // Shifting value between a leaf and its sibling keeps the total but changes
  // the hash, so the root no longer matches.
  let (leaves, position) = sample
  let level = leaf_level(leaves)
  let (root, total) = root_of(level)
  expect Some(leaf) = list.at(leaves, position)
  when proof_of(level, position) is {
    [] -> True
    [first, ..rest] ->
      first.sum == 0 || !verify(
        root,
        total,
        leaf.index,
        leaf.beneficiary,
        leaf.amount + 1,
        [ProofStep { ..first, sum: first.sum - 1 }, ..rest],
      )
  }
}
