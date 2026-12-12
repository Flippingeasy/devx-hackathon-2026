import { type FormEvent, useEffect, useState } from "react";

import { PROVIDER_NAMES, providerTitle } from "./chain";
import { Card, Notice } from "./components";
import { type ConnectionSettings, HOSTED, PROVIDER_KINDS, type ProviderKind } from "./config";
import { formatClock, formatRelative, shortAddress } from "./format";
import { useHashRoute, useNow } from "./hooks";
import { CampaignsPage } from "./pages/CampaignsPage";
import { ClaimPage } from "./pages/ClaimPage";
import { CreatePage } from "./pages/CreatePage";
import { VestingPage } from "./pages/VestingPage";
import { type ConnectedWallet, installedWallets, useApp } from "./state";

/** Small line icons, drawn on a 24-unit grid. */
const ICONS = {
  campaigns: "M12 4 4 8l8 4 8-4-8-4z M4 12l8 4 8-4 M4 16l8 4 8-4",
  create: "M5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5v-13A1.5 1.5 0 0 1 5.5 4z M12 8.5v7 M8.5 12h7",
  claim: "M12 3.5v10 M8 9.5l4 4 4-4 M4 14.5v3A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5v-3",
  vesting: "M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17z M12 7.5V12l3 2",
  home: "M4.5 10.5 12 4.5l7.5 6V19a1 1 0 0 1-1 1H15v-5.5H9V20H5.5a1 1 0 0 1-1-1z",
};

function Icon({ d }: { d: string }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

const ROUTES = [
  { id: "campaigns", label: "Campaigns", tab: "Campaigns", group: "Campaigns", icon: ICONS.campaigns, page: CampaignsPage },
  { id: "create", label: "Create campaign", tab: "Create", group: "Campaigns", icon: ICONS.create, page: CreatePage },
  { id: "claim", label: "Claim", tab: "Claim", group: "Rewards", icon: ICONS.claim, page: ClaimPage },
  { id: "vesting", label: "Vesting", tab: "Vesting", group: "Rewards", icon: ICONS.vesting, page: VestingPage },
] as const;

type Route = (typeof ROUTES)[number];

function Brand() {
  return (
    <a className="brand" href="#/campaigns">
      <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
        <rect width="32" height="32" rx="7" fill="currentColor" />
        <path
          d="M9 21.5 16 9l7 12.5"
          fill="none"
          stroke="#fff"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="16" cy="21.5" r="2.2" fill="#fff" />
      </svg>
      <span className="brand-name">
        <span className="brand-title">Sluice</span>
        <small>Cardano preprod</small>
      </span>
    </a>
  );
}

/** The wallet's icon, or its initials, in a circle. */
function Avatar({ wallet }: { wallet: ConnectedWallet }) {
  return (
    <span className="avatar" aria-hidden="true">
      {wallet.icon ? <img src={wallet.icon} alt="" /> : wallet.name.slice(0, 2).toUpperCase()}
    </span>
  );
}

/**
 * The wallet, where an account would sit: connect it from a list of the
 * wallets in this browser, or see which one is connected and disconnect it.
 * `compact` folds the connected wallet's details into a menu, for phones.
 */
function WalletMenu({ compact = false }: { compact?: boolean }) {
  const { wallet, walletBusy, connectWallet, disconnectWallet } = useApp();
  const [open, setOpen] = useState(false);

  if (wallet) {
    const details = (
      <span className="acct-name" title={wallet.changeAddress}>
        <b>{wallet.name}</b>
        <small className="mono">{shortAddress(wallet.changeAddress)}</small>
      </span>
    );
    const disconnect = (
      <button type="button" className="link" onClick={disconnectWallet}>
        Disconnect
      </button>
    );
    if (!compact) {
      return (
        <div className="acct">
          <Avatar wallet={wallet} />
          {details}
          {disconnect}
        </div>
      );
    }
    return (
      <div className="wallet-menu">
        <button
          type="button"
          className="avatar-button"
          aria-expanded={open}
          aria-label={`${wallet.name} wallet`}
          onClick={() => setOpen((o) => !o)}
        >
          <Avatar wallet={wallet} />
        </button>
        {open && (
          <div className="menu">
            <div className="acct">
              <Avatar wallet={wallet} />
              {details}
            </div>
            {disconnect}
          </div>
        )}
      </div>
    );
  }

  const wallets = open ? installedWallets() : [];
  return (
    <div className="wallet-menu">
      <button type="button" disabled={walletBusy} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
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
                className="menu-item"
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
      <fieldset className="choice">
        <legend className="field-label">Provider</legend>
        {PROVIDER_KINDS.map((kind) => (
          <label key={kind} className="radio">
            <input
              type="radio"
              name="provider"
              value={kind}
              checked={draft.provider === kind}
              onChange={() => setDraft({ ...draft, provider: kind as ProviderKind })}
            />
            {kind === "hosted" ? "This site's proxy" : PROVIDER_NAMES[kind]}
          </label>
        ))}
      </fieldset>
      {draft.provider === "hosted" && (
        <p className="muted small">
          Nothing to enter: this site forwards the app's requests to a preprod provider and adds its own key on the
          server. Choose Blockfrost or Demeter to use a key of your own instead.
        </p>
      )}
      {draft.provider === "koios" && (
        <p className="muted small">
          Koios needs no key. The dev server forwards requests to preprod Koios and adds KOIOS_API_KEY from .env when
          one is set. Without a token, public Koios allows about 5,000 requests a day from one address.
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
            {HOSTED ? "Use this site's proxy" : "Use the .env settings"}
          </button>
        )}
        <button type="button" className="link" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** What is wrong with the chain provider, if anything: a short title, and the whole story. */
function useProviderProblem(): { title: string; detail: string } | null {
  const { connection, providerError, rateLimit, tipError } = useApp();
  const kind = connection.provider;
  const name = PROVIDER_NAMES[kind];
  if (providerError) return { title: `${providerTitle(kind)} is not set up`, detail: providerError };
  if (rateLimit) {
    const waiting = `The app sends it nothing until ${formatClock(rateLimit.until)}, then tries once more, and waits longer each time the limit still holds.`;
    const detail =
      kind === "koios"
        ? `Public Koios allows about 5,000 requests a day from one address, and has stopped answering this one for now. ${waiting} A Blockfrost or Demeter key in frontend/.env (or under Change provider), or a Koios token in KOIOS_API_KEY, avoids the limit.`
        : kind === "hosted"
          ? `This site's proxy limits how often each visitor may ask, and the provider behind it has limits of its own. ${waiting} A Blockfrost or Demeter key of your own, under Change provider, avoids the wait.`
          : `${name} has stopped answering this key for now. ${waiting} Another key avoids the wait.`;
    return { title: `${providerTitle(kind)} rate limit reached`, detail };
  }
  if (tipError) return { title: `Cannot reach ${name}`, detail: tipError };
  return null;
}

/** Which network the app reads, through which provider, and how fresh its view of the chain is. */
function NetworkStatus({ editing, onToggle }: { editing: boolean; onToggle: () => void }) {
  const { connection, tip } = useApp();
  const problem = useProviderProblem();
  const now = useNow(5_000);
  const name = PROVIDER_NAMES[connection.provider];
  const tone = problem ? "bad" : tip ? "good" : "wait";

  return (
    <div className="net">
      <span className={`dot ${tone}`} aria-hidden="true" />
      <span className="net-name">
        <span className="net-line">
          <b className={problem ? "bad" : undefined}>
            {problem ? problem.title : tip ? `Preprod via ${name}` : `Connecting to ${name}…`}
          </b>
          <button type="button" className="link" onClick={onToggle}>
            {editing ? "Close" : "Change provider"}
          </button>
        </span>
        {!problem && tip && (
          <small>
            epoch {tip.epoch} · slot {tip.slot.toLocaleString()} · last block {formatRelative(tip.time, now)}
          </small>
        )}
      </span>
    </div>
  );
}

/** The provider's problem in full, at the top of every page. */
function ProviderProblem() {
  const problem = useProviderProblem();
  if (!problem) return null;
  return (
    <Notice tone="bad">
      <p>
        <b>{problem.title}.</b> {problem.detail}
      </p>
    </Notice>
  );
}

function Trail({ current }: { current: Route }) {
  return (
    <nav className="trail" aria-label="You are here">
      <a href="#/campaigns" aria-label="Campaigns">
        <Icon d={ICONS.home} />
      </a>
      <span aria-hidden="true">›</span>
      {current.group !== current.label && (
        <span className="trail-group">
          {current.group}
          <span aria-hidden="true">›</span>
        </span>
      )}
      <b>{current.label}</b>
    </nav>
  );
}

export function App() {
  const { walletError } = useApp();
  const route = useHashRoute("campaigns");
  const [editing, setEditing] = useState(false);
  const current: Route = ROUTES.find((r) => r.id === route) ?? ROUTES[0];
  const Page = current.page;
  const toggle = () => setEditing((e) => !e);
  const groups = [...new Set(ROUTES.map((r) => r.group))];

  // Each page opens at its top, as a new page would.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [route]);

  return (
    <div className="shell">
      <header className="mast">
        <Brand />
        <WalletMenu compact />
      </header>

      <aside className="side">
        <Brand />
        <nav className="nav" aria-label="Main">
          {groups.map((group) => (
            <div key={group}>
              <span className="nav-group">{group}</span>
              {ROUTES.filter((r) => r.group === group).map((r) => (
                <a key={r.id} href={`#/${r.id}`} aria-current={r.id === current.id ? "page" : undefined}>
                  <Icon d={r.icon} />
                  {r.label}
                </a>
              ))}
            </div>
          ))}
        </nav>
      </aside>

      <div className="frame">
        <header className="topbar">
          <Trail current={current} />
          <div className="topbar-end">
            <NetworkStatus editing={editing} onToggle={toggle} />
            <div className="acct-full">
              <WalletMenu />
            </div>
            <div className="acct-compact">
              <WalletMenu compact />
            </div>
          </div>
        </header>

        <main>
          <div className="statusline">
            <NetworkStatus editing={editing} onToggle={toggle} />
          </div>
          <ProviderProblem />
          {editing && (
            <Card title="Chain provider">
              <ConnectionForm onDone={() => setEditing(false)} />
            </Card>
          )}
          {walletError && <Notice tone="bad">{walletError}</Notice>}
          {route !== current.id && <Notice tone="warn">There is no page “{route}”. Showing campaigns.</Notice>}
          <Page />
          <footer className="foot muted small">
            Rewards are paid into ContractsLibrary linear vesting. Preprod test network only: test ada has no value.
          </footer>
        </main>
      </div>

      <nav className="tabbar" aria-label="Main">
        {ROUTES.map((r) => (
          <a key={r.id} href={`#/${r.id}`} aria-current={r.id === current.id ? "page" : undefined}>
            <span className="tab-icon">
              <Icon d={r.icon} />
            </span>
            <span>{r.tab}</span>
          </a>
        ))}
      </nav>
    </div>
  );
}
