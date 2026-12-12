// The chain provider (Blockfrost, Koios, Demeter, or the hosting site's own
// proxy) and the chain's clock. The app runs on preprod only.

import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";

import { CHAIN_PATH, type ConnectionSettings, type ProviderKind } from "./config";
import { guardProvider } from "./rate-limit";

export const NETWORK = "preprod" as const;
export const NETWORK_ID = 0;

/**
 * Both providers read and submit. Give one object to everything that reads the
 * chain: Mesh caches reads per provider object, and a submit through it clears
 * that cache.
 */
export type ChainProvider = BlockfrostProvider | KoiosProvider;

export class ConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionError";
  }
}

/** Each provider's name, as it reads in a sentence: "Preprod via this site's proxy". */
export const PROVIDER_NAMES: Record<ProviderKind, string> = {
  koios: "Koios",
  blockfrost: "Blockfrost",
  demeter: "Demeter",
  hosted: "this site's proxy",
};

/** The name that starts a short title, such as "Proxy rate limit reached". */
export function providerTitle(kind: ProviderKind): string {
  return kind === "hosted" ? "Proxy" : PROVIDER_NAMES[kind];
}

/** The hosting site's own chain proxy: Blockfrost's API, with the key added on the server. */
export function hostedUrl(origin: string): string {
  return `${origin}${CHAIN_PATH}`;
}

/** Demeter's Blockfrost-compatible API on preprod; the key is part of the hostname. */
export function demeterUrl(apiKey: string): string {
  return `https://${apiKey}.cardano-preprod.blockfrost-m1.demeter.run/api/v0`;
}

/** Koios is reached through the dev server's proxy, which adds the optional API key. */
export function koiosUrl(origin: string): string {
  return `${origin}/koios/api/v1`;
}

/** The provider the settings name, which stops asking for a while when it answers 429 (see rate-limit.ts). */
export function createProvider(settings: ConnectionSettings): ChainProvider {
  return guardProvider(newProvider(settings), settings.provider, providerTitle(settings.provider));
}

function newProvider(settings: ConnectionSettings): ChainProvider {
  switch (settings.provider) {
    case "blockfrost": {
      const id = settings.blockfrostProjectId;
      if (!id) throw new ConnectionError("Enter a Blockfrost project id for preprod.");
      if (!id.startsWith("preprod")) {
        const network = /^(mainnet|preview)/.exec(id)?.[1];
        throw new ConnectionError(
          network
            ? `That is a ${network} project id. This app runs on preprod: use a preprod project.`
            : "A Blockfrost preprod project id starts with “preprod”.",
        );
      }
      // Mesh reads the network from the id's prefix: cardano-preprod.blockfrost.io.
      return new BlockfrostProvider(id);
    }
    case "demeter": {
      const key = settings.demeterApiKey;
      if (!key) throw new ConnectionError("Enter a Demeter API key for preprod.");
      if (!/^[A-Za-z0-9_-]+$/.test(key)) {
        throw new ConnectionError("A Demeter API key holds only letters, digits, “_” and “-”.");
      }
      return new BlockfrostProvider(demeterUrl(key));
    }
    case "koios":
      // No token here: the proxy replaces the Authorization header.
      return new KoiosProvider(koiosUrl(window.location.origin));
    case "hosted":
      // No key here either: the site's proxy adds it. Given a URL, Mesh takes
      // the network as mainnet, which only its ADA Handle lookups use; the
      // app's transactions take preprod from NETWORK, as with Demeter's URL.
      return new BlockfrostProvider(hostedUrl(window.location.origin));
  }
}

export type Tip = { slot: number; time: number; epoch: number; height?: number };

/** The latest block. Its time (POSIX ms) is the chain's "now". */
export async function fetchTip(provider: ChainProvider): Promise<Tip> {
  const block = await provider.fetchLatestBlock();
  return {
    slot: Number(block.slot),
    time: Number(block.time) * 1000,
    epoch: Number(block.epoch),
    height: block.height,
  };
}

/**
 * The chain's "now": the latest block's time. A validity range starting there
 * is never ahead of the slot the node checks it against, as the local clock
 * can be while the next block is pending.
 */
export async function chainTime(provider: ChainProvider): Promise<number> {
  return (await fetchTip(provider)).time;
}

export const explorer = {
  tx: (hash: string) => `https://preprod.cardanoscan.io/transaction/${hash}`,
  address: (address: string) => `https://preprod.cardanoscan.io/address/${address}`,
};
