// Credentials and addresses as datums hold them, through the off-chain
// library, which decodes every datum the app reads.

import {
  addressToBech32,
  type Credential,
  type PlutusAddress,
  sameCredential,
} from "devx-hackathon-2026-off-chain";

import { NETWORK_ID } from "./chain";

export type { Credential, PlutusAddress };
export { sameCredential };

/** An address from a datum as preprod bech32, or null when it has no such form. */
export function bech32Of(address: PlutusAddress): string | null {
  try {
    return addressToBech32(address, NETWORK_ID);
  } catch {
    return null;
  }
}
