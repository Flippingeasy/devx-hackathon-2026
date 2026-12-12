// How the browser reaches preprod. Defaults come from .env (VITE_ variables);
// the Connection panel can override them for this browser, in localStorage.

/**
 * koios, blockfrost and demeter are reached as their names say; hosted is a
 * Blockfrost-compatible API on the site's own origin, a proxy that adds its
 * provider key on the server (see ../hosting).
 */
export type ProviderKind = "koios" | "blockfrost" | "demeter" | "hosted";

export type ConnectionSettings = {
  provider: ProviderKind;
  /** Blockfrost preprod project id; called directly from the browser. */
  blockfrostProjectId: string;
  /** Demeter preprod key for its Blockfrost-compatible API. */
  demeterApiKey: string;
};

const STORAGE_KEY = "campaign-engine.connection";

/** Whether this build was made for a host with its own chain proxy (VITE_PROVIDER=hosted). */
export const HOSTED = (import.meta.env.VITE_PROVIDER ?? "").trim().toLowerCase() === "hosted";

/**
 * The providers a visitor can choose. A hosted build offers its proxy in place
 * of Koios, which is reached through the dev server and so works only there.
 */
export const PROVIDER_KINDS: ProviderKind[] = HOSTED
  ? ["hosted", "blockfrost", "demeter"]
  : ["koios", "blockfrost", "demeter"];

/** Where the hosted proxy answers on the site's own origin: VITE_CHAIN_PATH, else /chain. */
export const CHAIN_PATH = `/${(import.meta.env.VITE_CHAIN_PATH ?? "").trim().replace(/^\/+|\/+$/g, "") || "chain"}`;

/** localStorage, tolerating browsers where it is unavailable. */
export function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStored(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage may be unavailable (private mode); the value then lasts for this visit.
  }
}

function isProviderKind(value: unknown): value is ProviderKind {
  return typeof value === "string" && (PROVIDER_KINDS as string[]).includes(value);
}

/**
 * The defaults from .env. With VITE_PROVIDER blank, Blockfrost is used when a
 * project id is set, then Demeter when a key is set, else Koios, which needs no key.
 * A hosted build uses its proxy and takes no key from its build settings.
 */
export function envConnection(): ConnectionSettings {
  const env = import.meta.env;
  const blockfrostProjectId = HOSTED ? "" : (env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
  const demeterApiKey = HOSTED ? "" : (env.VITE_DEMETER_API_KEY ?? "").trim();
  const chosen = (env.VITE_PROVIDER ?? "").trim().toLowerCase();
  const provider: ProviderKind = isProviderKind(chosen)
    ? chosen
    : blockfrostProjectId
      ? "blockfrost"
      : demeterApiKey
        ? "demeter"
        : "koios";
  return { provider, blockfrostProjectId, demeterApiKey };
}

/** The settings saved in this browser, else the .env defaults. */
export function loadConnection(): { settings: ConnectionSettings; saved: boolean } {
  try {
    const raw = readStored(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ConnectionSettings>;
      if (isProviderKind(parsed.provider)) {
        return {
          settings: {
            provider: parsed.provider,
            blockfrostProjectId: String(parsed.blockfrostProjectId ?? "").trim(),
            demeterApiKey: String(parsed.demeterApiKey ?? "").trim(),
          },
          saved: true,
        };
      }
    }
  } catch {
    // Unreadable settings: fall back to the defaults.
  }
  return { settings: envConnection(), saved: false };
}

/** Save settings for this browser, or forget them with null. */
export function saveConnection(settings: ConnectionSettings | null): void {
  writeStored(STORAGE_KEY, settings ? JSON.stringify(settings) : null);
}
