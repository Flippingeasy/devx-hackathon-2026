// App-wide state: how to reach the chain, the chain's tip, the deployment, and
// the connected CIP-30 wallet.

import { BrowserWallet, deserializeAddress, type Wallet } from "@meshsdk/core";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

import { type ChainProvider, createProvider, fetchTip, NETWORK, NETWORK_ID, type Tip } from "./chain";
import { type ConnectionSettings, loadConnection, readStored, saveConnection, writeStored } from "./config";
import { DEPLOYMENT, type DeploymentStatus } from "./deployment";
import type { EngineContext } from "./engine";
import type { Credential } from "./plutus";
import { errorMessage } from "./tx";

export type ConnectedWallet = {
  id: string;
  name: string;
  icon: string;
  api: BrowserWallet;
  changeAddress: string;
  /** The payment credentials of the wallet's addresses: what a leaf or vesting beneficiary names. */
  credentials: Credential[];
};

type AppState = {
  connection: ConnectionSettings;
  /** Whether the connection comes from this browser's saved settings rather than .env. */
  connectionSaved: boolean;
  updateConnection: (next: ConnectionSettings | null) => void;
  provider: ChainProvider | null;
  providerError: string | null;
  tip: Tip | null;
  tipError: string | null;
  deployment: DeploymentStatus;
  wallet: ConnectedWallet | null;
  walletBusy: boolean;
  walletError: string | null;
  connectWallet: (id: string) => Promise<void>;
  disconnectWallet: () => void;
  /** Bumped after a transaction lands, so pages read the chain again. */
  version: number;
  refresh: () => void;
  /** What the engine builders need, once a provider and a wallet are there. */
  engineContext: EngineContext | null;
};

const AppContext = createContext<AppState | null>(null);

const WALLET_KEY = "campaign-engine.wallet";

export function useApp(): AppState {
  const state = useContext(AppContext);
  if (!state) throw new Error("useApp must be used inside <AppProvider>");
  return state;
}

/** Every payment key hash the wallet shows, from its used, unused and change addresses. */
async function walletCredentials(api: BrowserWallet, changeAddress: string): Promise<Credential[]> {
  const addresses = [
    changeAddress,
    ...(await api.getUsedAddresses().catch(() => [] as string[])),
    ...(await api.getUnusedAddresses().catch(() => [] as string[])),
  ];
  const hashes = new Set<string>();
  for (const address of addresses) {
    try {
      const { pubKeyHash } = deserializeAddress(address);
      if (pubKeyHash) hashes.add(pubKeyHash.toLowerCase());
    } catch {
      // not a Shelley address
    }
  }
  return [...hashes].map((hash) => ({ kind: "key", hash }));
}

export function installedWallets(): Wallet[] {
  try {
    return BrowserWallet.getInstalledWallets();
  } catch {
    return [];
  }
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [{ settings: connection, saved: connectionSaved }, setConnection] = useState(loadConnection);
  const [tip, setTip] = useState<Tip | null>(null);
  const [tipError, setTipError] = useState<string | null>(null);
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [walletBusy, setWalletBusy] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  const { provider, providerError } = useMemo(() => {
    try {
      return { provider: createProvider(connection), providerError: null };
    } catch (error) {
      return { provider: null, providerError: errorMessage(error) };
    }
  }, [connection]);

  const updateConnection = useCallback((next: ConnectionSettings | null) => {
    saveConnection(next);
    setConnection(loadConnection());
  }, []);

  // Follow the tip: it shows the connection works, and it is the chain's clock.
  useEffect(() => {
    setTip(null);
    setTipError(null);
    if (!provider) return;
    let stopped = false;
    const poll = async () => {
      try {
        const next = await fetchTip(provider);
        if (!stopped) {
          setTip(next);
          setTipError(null);
        }
      } catch (error) {
        if (!stopped) setTipError(errorMessage(error));
      }
    };
    void poll();
    const timer = window.setInterval(poll, 20_000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [provider]);

  const connectWallet = useCallback(async (id: string) => {
    setWalletBusy(true);
    setWalletError(null);
    try {
      const info = installedWallets().find((w) => w.id === id);
      const api = await BrowserWallet.enable(id);
      const networkId = await api.getNetworkId();
      if (networkId !== NETWORK_ID) {
        throw new Error(`The wallet is on mainnet. Switch it to ${NETWORK} and connect again.`);
      }
      const changeAddress = await api.getChangeAddress();
      setWallet({
        id,
        name: info?.name ?? id,
        icon: info?.icon ?? "",
        api,
        changeAddress,
        credentials: await walletCredentials(api, changeAddress),
      });
      writeStored(WALLET_KEY, id);
    } catch (error) {
      setWallet(null);
      setWalletError(errorMessage(error));
    } finally {
      setWalletBusy(false);
    }
  }, []);

  const disconnectWallet = useCallback(() => {
    setWallet(null);
    setWalletError(null);
    writeStored(WALLET_KEY, null);
  }, []);

  // Reconnect the last wallet, without a prompt, when it is still authorized.
  useEffect(() => {
    const id = readStored(WALLET_KEY);
    const injected = (window.cardano as unknown as Record<string, { isEnabled?: () => Promise<boolean> }> | undefined)?.[
      id ?? ""
    ];
    if (!id || !injected?.isEnabled) return;
    injected.isEnabled().then(
      (enabled) => {
        if (enabled) void connectWallet(id);
      },
      () => undefined,
    );
  }, [connectWallet]);

  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  const engineContext = useMemo<EngineContext | null>(
    () =>
      provider && wallet
        ? { provider, network: NETWORK, wallet: wallet.api, deployment: DEPLOYMENT.deployment }
        : null,
    [provider, wallet],
  );

  const value: AppState = {
    connection,
    connectionSaved,
    updateConnection,
    provider,
    providerError,
    tip,
    tipError,
    deployment: DEPLOYMENT,
    wallet,
    walletBusy,
    walletError,
    connectWallet,
    disconnectWallet,
    version,
    refresh,
    engineContext,
  };
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
