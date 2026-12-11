// Signing, submitting and following a built transaction, and turning the
// errors of wallets, providers and Mesh into one readable line.

import type { BrowserWallet, BuiltTx } from "@meshsdk/core";

export type TxPhase =
  | { step: "idle" }
  | { step: "building" }
  | { step: "signing" }
  | { step: "submitting" }
  | { step: "confirming"; hash: string }
  | { step: "confirmed"; hash: string }
  | { step: "unconfirmed"; hash: string }
  | { step: "failed"; message: string; hash?: string };

export function isBusy(phase: TxPhase): boolean {
  return ["building", "signing", "submitting", "confirming"].includes(phase.step);
}

/** Pull a readable message out of a provider's JSON error text. */
function fromJsonText(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as { data?: unknown; status?: unknown };
    const data = parsed.data as { message?: unknown; error?: unknown } | string | undefined;
    if (typeof data === "string") return data;
    if (typeof data?.message === "string") return data.message;
    if (typeof data?.error === "string") return data.error;
    if (parsed.status !== undefined) return `The provider answered with status ${String(parsed.status)}.`;
  } catch {
    // not JSON
  }
  return null;
}

export function errorMessage(error: unknown): string {
  // A wallet extension that restarted (after an update, a network switch or a
  // new wallet) leaves this page holding a dead connection to it.
  const named = error as { name?: unknown; message?: unknown } | null;
  const raw = `${typeof named?.name === "string" ? named.name : ""} ${
    typeof named?.message === "string" ? named.message : typeof error === "string" ? error : ""
  }`;
  if (/RemoteApiShutdown|was shutdown|can no longer be used|Extension context invalidated/i.test(raw)) {
    return "The wallet extension restarted while this page was open. Reload the page, then connect again.";
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "SIGN_DECLINED" || code === 2) return "The transaction was not signed: the wallet declined.";
  if (code === "MISSING_SIGNATURES") return "The wallet did not sign for every key the transaction needs.";
  const info = (error as { info?: unknown } | null)?.info;
  if (typeof info === "string" && info) return info; // CIP-30 errors
  const text =
    error instanceof Error ? error.message : typeof error === "string" ? error : null;
  if (text) return fromJsonText(text) ?? text;
  return "Something went wrong.";
}

/**
 * Sign with the wallet, submit through the builder's provider, and wait until
 * the transaction is in a block. `onPhase` hears every step. Says whether the
 * transaction was seen in a block in time.
 */
export async function signSubmitAwait(
  built: BuiltTx,
  wallet: BrowserWallet,
  onPhase: (phase: TxPhase) => void,
): Promise<"confirmed" | "unconfirmed"> {
  onPhase({ step: "signing" });
  await built.sign({ signers: [wallet] });
  onPhase({ step: "submitting" });
  await built.submit();
  const hash = built.txHash;
  onPhase({ step: "confirming", hash });
  try {
    await built.awaitInclusion({ timeoutMs: 300_000, pollMs: 10_000 });
    onPhase({ step: "confirmed", hash });
    return "confirmed";
  } catch {
    onPhase({ step: "unconfirmed", hash });
    return "unconfirmed";
  }
}
