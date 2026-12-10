import {
  type BuiltTx,
  mint,
  type NativeScript,
  output,
  type Payer,
  resolveNativeScriptHash,
  stringToHex,
  type TxBuilder,
} from "@meshsdk/core";

// A demo token for trying the engine on a public testnet: a native asset whose
// holders a campaign can reward. Its policy is a native script that only one
// key can sign for, so only that wallet can mint (or burn) it, and minting
// again later adds to the same asset. One transaction mints the total and pays
// each recipient its share.

/** Largest quantity one transaction can mint: the ledger's mint field is a signed 64-bit integer. */
const MAX_MINT = 2n ** 63n - 1n;

/** The policy: a native script satisfied by `keyHash`'s signature alone. */
export function demoTokenPolicy(keyHash: string): { script: NativeScript; policyId: string } {
  if (!/^[0-9a-f]{56}$/.test(keyHash)) throw new Error(`Not a key hash: ${keyHash}`);
  const script: NativeScript = { type: "sig", keyHash };
  return { script, policyId: resolveNativeScriptHash(script) };
}

/** One recipient: an address and the quantity it gets. */
export type DemoTokenRecipient = { address: string; quantity: bigint };

/**
 * Build the transaction that mints the demo token `name` (UTF-8, up to 32
 * bytes) under `keyHash`'s policy and pays each recipient its quantity, the
 * payer adding each output's min-ada. Several entries for one address become
 * one output. Returns the built, UNSIGNED transaction: the payer must hold
 * `keyHash` to sign it.
 */
export async function buildDemoToken(input: {
  builder: TxBuilder;
  payer: Payer;
  keyHash: string;
  name: string;
  recipients: DemoTokenRecipient[];
}): Promise<{ built: BuiltTx; policyId: string; assetName: string; minted: bigint }> {
  const assetName = stringToHex(input.name);
  if (assetName.length === 0 || assetName.length > 64) {
    throw new Error("The token name must be 1 to 32 bytes of UTF-8");
  }
  if (input.recipients.length === 0) throw new Error("Give at least one recipient");
  const shares = new Map<string, bigint>();
  for (const { address, quantity } of input.recipients) {
    if (quantity <= 0n) throw new Error(`The quantity for ${address} must be positive`);
    shares.set(address, (shares.get(address) ?? 0n) + quantity);
  }
  const minted = [...shares.values()].reduce((acc, q) => acc + q, 0n);
  if (minted > MAX_MINT) throw new Error(`One transaction mints at most ${MAX_MINT}`);

  const { script, policyId } = demoTokenPolicy(input.keyHash);
  const unit = policyId + assetName;
  const built = await input.builder.build(
    [
      mint.native({ script, assets: { [assetName]: minted }, label: "mint" }),
      [...shares].map(([address, quantity], i) =>
        output({ address, value: { [unit]: quantity }, label: `recipient-${i}` }),
      ),
    ],
    { payer: input.payer },
  );
  return { built, policyId, assetName, minted };
}
