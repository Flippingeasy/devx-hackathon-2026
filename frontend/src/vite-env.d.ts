/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** koios, blockfrost, demeter or hosted; blank picks one from the keys that are set. */
  readonly VITE_PROVIDER?: string;
  /** With VITE_PROVIDER=hosted: the path of the chain proxy on the site's own origin (default /chain). */
  readonly VITE_CHAIN_PATH?: string;
  /** Blockfrost preprod project id, used directly from the browser. */
  readonly VITE_BLOCKFROST_PROJECT_ID?: string;
  /** Demeter preprod key for its Blockfrost-compatible API. */
  readonly VITE_DEMETER_API_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
