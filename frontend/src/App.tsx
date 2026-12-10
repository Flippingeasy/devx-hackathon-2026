import { type FormEvent, useState } from "react";

import { PROVIDER_NAMES } from "./chain";
import { Notice } from "./components";
import { type ConnectionSettings, PROVIDER_KINDS, type ProviderKind } from "./config";
import { formatRelative, shortAddress } from "./format";
import { useHashRoute, useNow } from "./hooks";
import { CampaignsPage } from "./pages/CampaignsPage";
import { ClaimPage } from "./pages/ClaimPage";
import { CreatePage } from "./pages/CreatePage";
import { VestingPage } from "./pages/VestingPage";
import { installedWallets, useApp } from "./state";

const ROUTES = [
  { id: "campaigns", label: "Campaigns", page: CampaignsPage },
  { id: "claim", label: "Claim", page: ClaimPage },
  { id: "vesting", label: "Vesting", page: VestingPage },
  { id: "create", label: "Create campaign", page: CreatePage },
] as const;

function WalletMenu() {
  const { wallet, walletBusy, walletError, connectWallet, disconnectWallet } = useApp();
  const [open, setOpen] = useState(false);

  if (wallet) {
    return (
      <div className="wallet">
        {wallet.icon && <img src={wallet.icon} alt="" />}
        <span title={wallet.changeAddress}>
          {wallet.name} <span className="mono muted">{shortAddress(wallet.changeAddress)}</span>
        </span>
        <button type="button" className="link" onClick={disconnectWallet}>
          Disconnect
        </button>
      </div>
    );
  }

  const wallets = open ? installedWallets() : [];
  return (
    <div className="wallet-menu">
      <button type="button" className="primary" disabled={walletBusy} onClick={() => setOpen((o) => !o)}>
        {walletBusy ? "Connecting…" : "Connect wallet"}
      </button>
      {open && (
        <div className="menu" role="menu">
          {wallets.length === 0 ? (
            <p className="muted small">
              No Cardano wallet found in this browser. Install a CIP-30 wallet such as Eternl or Lace, and set it to
              preprod.
            </p>
          ) : (
            wallets.map((w) => (
              <button
                key={w.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  void connectWallet(w.id);
                }}
              >
                {w.icon && <img src={w.icon} alt="" />} {w.name}
              </button>
            ))
          )}
        </div>
      )}
      {walletError && <span className="field-error">{walletError}</span>}
    </div>
  );
}

function ConnectionForm({ onDone }: { onDone: () => void }) {
  const { connection, connectionSaved, updateConnection } = useApp();
  const [draft, setDraft] = useState<ConnectionSettings>(connection);

  const save = (event: FormEvent) => {
    event.preventDefault();
    updateConnection({
      ...draft,
      blockfrostProjectId: draft.blockfrostProjectId.trim(),
      demeterApiKey: draft.demeterApiKey.trim(),
    });
    onDone();
  };

  return (
    <form className="connection-form" onSubmit={save}>
      <fieldset>
        <legend>Provider</legend>
        {PROVIDER_KINDS.map((kind) => (
          <label key={kind} className="radio">
            <input
              type="radio"
              name="provider"
              value={kind}
              checked={draft.provider === kind}
              onChange={() => setDraft({ ...draft, provider: kind as ProviderKind })}
            />
            {PROVIDER_NAMES[kind]}
          </label>
        ))}
      </fieldset>
      {draft.provider === "koios" && (
        <p className="muted small">
          Koios needs no key. The dev server forwards requests to preprod Koios and adds KOIOS_API_KEY from .env when
          one is set.
        </p>
      )}
      {draft.provider === "blockfrost" && (
        <label className="field">
          <span className="field-label">Blockfrost project id (preprod)</span>
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="preprod…"
            value={draft.blockfrostProjectId}
            onChange={(e) => setDraft({ ...draft, blockfrostProjectId: e.target.value })}
          />
        </label>
      )}
      {draft.provider === "demeter" && (
        <label className="field">
          <span className="field-label">Demeter API key (preprod, Blockfrost-compatible)</span>
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="dmtr_…"
            value={draft.demeterApiKey}
            onChange={(e) => setDraft({ ...draft, demeterApiKey: e.target.value })}
          />
        </label>
      )}
      <p className="muted small">Saved in this browser only. Keys entered here are sent only to the provider.</p>
      <div className="actions">
        <button type="submit" className="primary">
          Save
        </button>
        {connectionSaved && (
          <button
            type="button"
            onClick={() => {
              updateConnection(null);
              onDone();
            }}
          >
            Use the .env settings
          </button>
        )}
        <button type="button" className="link" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function ConnectionBar() {
  const { connection, providerError, tip, tipError } = useApp();
  const [editing, setEditing] = useState(false);
  const now = useNow(5_000);
  const name = PROVIDER_NAMES[connection.provider];

  let status;
  if (providerError) status = <span className="bad">{providerError}</span>;
  else if (tipError) status = <span className="bad">{`Cannot reach ${name}: ${tipError}`}</span>;
  else if (tip)
    status = (
      <span>
        <span className="dot good" /> Preprod via {name} · epoch {tip.epoch} · slot {tip.slot.toLocaleString()} · last
        block {formatRelative(tip.time, now)}
      </span>
    );
  else status = <span className="muted">Connecting to {name}…</span>;

  return (
    <div className="connection">
      <div className="connection-line">
        {status}
        <button type="button" className="link" onClick={() => setEditing((e) => !e)}>
          {editing ? "Close" : "Change provider"}
        </button>
      </div>
      {editing && <ConnectionForm onDone={() => setEditing(false)} />}
    </div>
  );
}

export function App() {
  const route = useHashRoute("campaigns");
  const current = ROUTES.find((r) => r.id === route) ?? ROUTES[0];
  const Page = current.page;

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <a href="#/campaigns">Incentive Campaigns</a>
          <span className="network">preprod</span>
        </div>
        <nav>
          {ROUTES.map((r) => (
            <a key={r.id} href={`#/${r.id}`} className={r.id === current.id ? "active" : ""}>
              {r.label}
            </a>
          ))}
        </nav>
        <WalletMenu />
      </header>
      <ConnectionBar />
      <main>
        {route !== current.id && <Notice tone="warn">There is no page “{route}”. Showing campaigns.</Notice>}
        <Page />
      </main>
      <footer className="muted small">
        Rewards are paid into ContractsLibrary linear vesting. Preprod test network only: test ada has no value.
      </footer>
    </div>
  );
}
