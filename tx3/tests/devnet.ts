/**
 * Drives an ephemeral Cardano devnet from vitest through the Tx3 toolchain.
 *
 * `TrixDevnet.start` wipes trix's `.tx3` state directory, boots `trix devnet`
 * (a dolos node) as a child process in a process group of its own, waits until
 * the endpoints trix generates are serving, and returns handles for wallets,
 * chain queries and time. `stop` ends the process group, waits until its ports
 * are free and wipes the state, so every run starts from a fresh chain.
 *
 * Adapted from ContractsLibrary's Tx3 test harness, `offchain/tx3/devnet/utils.ts`
 * in https://github.com/input-output-hk/contracts-library (Apache-2.0), trimmed
 * to what this suite uses. Two things differ: the faucet key is generated for
 * each run instead of being committed, and UTxOs are read with their assets
 * and inline datums.
 *
 * Needs `trix` (and the dolos it spawns) on PATH, or TRIX_BIN naming it.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ed25519 } from "@noble/curves/ed25519";
import { blake2b } from "@noble/hashes/blake2b";
import { bech32 } from "bech32";
import { Ed25519Signer, Party, PollConfig } from "tx3-sdk";

/** Polls once a second for up to two minutes: the devnet makes a block every 5 s. */
export const DEVNET_POLL = new PollConfig(120, 1000);

const BOOT_TIMEOUT_MS = 120_000;
const TRIX_BIN = process.env.TRIX_BIN ?? "trix";

/**
 * The ports trix's dolos template binds. They are fixed there, so another
 * devnet, or a dolos left behind by a crashed run, holds exactly these.
 */
const DOLOS_TRP_PORT = 8164;
const DOLOS_MINIBF_PORT = 3164;

/** Lovelace the faucet holds at genesis. */
const FAUCET_LOVELACE = 1_000_000_000_000n;

export interface DevnetWallet {
  readonly name: string;
  /** Bech32 enterprise address on the test network. */
  readonly address: string;
  /** Blake2b-224 hash of the wallet's public key, hex. */
  readonly keyHash: string;
  /** The party to bind to a protocol client: it signs for this wallet. */
  readonly party: Party;
}

/** A UTxO at a devnet address. */
export interface DevnetUtxo {
  readonly txHash: string;
  readonly outputIndex: number;
  /** `txHash#outputIndex`, the form Tx3 takes for a `UtxoRef`. */
  readonly ref: string;
  readonly lovelace: bigint;
  /** Every asset by unit: `lovelace`, or policy id + asset name in hex. */
  readonly assets: Record<string, bigint>;
  /** The inline datum as CBOR hex, when there is one. */
  readonly inlineDatum: string | null;
}

export interface ChainTip {
  readonly slot: number;
  /** POSIX ms of the start of the tip's slot, as a validator reads it. */
  readonly timeMs: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** A fresh key and its enterprise address on the test network. */
function newKey(): { address: string; keyHash: string; privateKeyHex: string } {
  const privateKey = randomBytes(32);
  const keyHash = blake2b(ed25519.getPublicKey(privateKey), { dkLen: 28 });
  const bytes = new Uint8Array(29);
  bytes[0] = 0x60; // enterprise address, key credential, network 0
  bytes.set(keyHash, 1);
  return {
    address: bech32.encode("addr_test", bech32.toWords(bytes), 1023),
    keyHash: toHex(keyHash),
    privateKeyHex: toHex(privateKey),
  };
}

function newWallet(name: string): DevnetWallet {
  const key = newKey();
  return {
    name,
    address: key.address,
    keyHash: key.keyHash,
    party: Party.signer(Ed25519Signer.fromHex(key.address, key.privateKeyHex)),
  };
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** The listen port of one `[serve.<section>]` of a dolos.toml. */
function servePort(toml: string, section: string): number | undefined {
  const match = toml.match(
    new RegExp(`\\[serve\\.${section}\\][^[]*?listen_address\\s*=\\s*"\\[::\\]:(\\d+)"`),
  );
  return match ? Number(match[1]) : undefined;
}

/** Is the chain producing blocks, and does the TRP port answer JSON-RPC? */
async function healthy(minibfPort: number, trpPort: number): Promise<boolean> {
  try {
    const blocks = await fetch(`http://localhost:${minibfPort}/blocks/latest`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!blocks.ok) return false;
    const tip = (await blocks.json()) as { height?: number };
    if ((tip.height ?? 0) < 1) return false;

    const trp = await fetch(`http://localhost:${trpPort}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "trp.checkStatus", params: { hashes: [] } }),
      signal: AbortSignal.timeout(2000),
    });
    if (!trp.ok) return false;
    return ((await trp.json()) as { jsonrpc?: string }).jsonrpc === "2.0";
  } catch {
    return false;
  }
}

export class TrixDevnet {
  private constructor(
    /** The Tx3 resolver (TRP) endpoint. */
    readonly trpUrl: string,
    private readonly minibfUrl: string,
    private readonly proc: ChildProcess,
    /** The ledger's slot to time mapping: POSIX ms of slot 0, and a slot's length. */
    readonly slotConfig: { zeroTimeMs: number; slotLengthMs: number },
    /** Holds all the devnet's ada at genesis. */
    readonly faucet: DevnetWallet,
    private readonly stateDir: string,
    private readonly configDir: string,
  ) {
    process.once("exit", this.kill);
  }

  /** Boot a fresh devnet for the Tx3 project in `projectRoot`. */
  static async start(projectRoot: string): Promise<TrixDevnet> {
    const stateDir = join(projectRoot, ".tx3");
    rmSync(stateDir, { recursive: true, force: true });

    // trix writes its dolos config with fixed ports and spawns the node at
    // once, so a conflict can only be caught beforehand.
    for (const port of [DOLOS_TRP_PORT, DOLOS_MINIBF_PORT]) {
      if (await portInUse(port)) {
        throw new Error(
          `localhost:${port} is already in use: another trix devnet is running, or a dolos ` +
            `was left behind by a crashed run. Stop it first (lsof -ti :${port} | xargs kill).`,
        );
      }
    }

    // Genesis funds one address, the faucet's. Its key lives only in this
    // process: trix sees the address alone.
    const faucet = newWallet("faucet");
    const configDir = mkdtempSync(join(tmpdir(), "campaign-engine-devnet-"));
    const config = join(configDir, "devnet.toml");
    writeFileSync(config, `[[utxos]]\naddress = "${faucet.address}"\nvalue = ${FAUCET_LOVELACE}\n`);

    // A process group of its own, so stopping it takes trix and its dolos down
    // together.
    const proc = spawn(TRIX_BIN, ["devnet", "--config", config], {
      cwd: projectRoot,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let log = "";
    const capture = (chunk: Buffer): void => {
      log = (log + chunk.toString()).slice(-16_384);
      if (process.env.DEBUG_TRIX) process.stderr.write(`[trix] ${chunk}`);
    };
    proc.stdout?.on("data", capture);
    proc.stderr?.on("data", capture);

    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let spawnError: Error | undefined;
    proc.on("exit", (code, signal) => {
      exited = { code, signal };
    });
    proc.on("error", (error) => {
      spawnError = error;
    });

    const fail = (message: string): Error => {
      try {
        if (proc.pid !== undefined) process.kill(-proc.pid, "SIGKILL");
      } catch {
        // already gone
      }
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(configDir, { recursive: true, force: true });
      return new Error(`${message}\n${log}`);
    };

    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    let trpPort: number | undefined;
    let minibfPort: number | undefined;
    for (;;) {
      if (spawnError) throw fail(`could not start ${TRIX_BIN}: ${spawnError.message}`);
      if (exited) {
        throw fail(`trix devnet exited while booting (code ${exited.code}, signal ${exited.signal})`);
      }
      const toml = join(stateDir, "dolos", "dolos.toml");
      if (trpPort === undefined && existsSync(toml)) {
        const text = readFileSync(toml, "utf8");
        trpPort = servePort(text, "trp");
        minibfPort = servePort(text, "minibf");
      }
      if (trpPort !== undefined && minibfPort !== undefined && (await healthy(minibfPort, trpPort))) break;
      if (Date.now() > deadline) throw fail(`trix devnet was not serving within ${BOOT_TIMEOUT_MS} ms`);
      await sleep(500);
    }

    // The ledger's slot to time mapping: time(slot) = systemStart + slot * slotLength.
    const genesis = JSON.parse(readFileSync(join(stateDir, "dolos", "shelley.json"), "utf8")) as {
      systemStart?: string;
      slotLength?: number;
    };
    const zeroTimeMs = Date.parse(genesis.systemStart ?? "");
    if (Number.isNaN(zeroTimeMs)) throw fail("the generated shelley genesis has no valid systemStart");

    return new TrixDevnet(
      `http://localhost:${trpPort}`,
      `http://localhost:${minibfPort}`,
      proc,
      { zeroTimeMs, slotLengthMs: (genesis.slotLength ?? 1) * 1000 },
      faucet,
      stateDir,
      configDir,
    );
  }

  /** A fresh wallet with a random key. It holds nothing until it is paid. */
  wallet(name: string): DevnetWallet {
    return newWallet(name);
  }

  /** The UTxOs at an address. */
  async utxosOf(address: string): Promise<DevnetUtxo[]> {
    const response = await fetch(`${this.minibfUrl}/addresses/${address}/utxos`);
    if (response.status === 404) return [];
    if (!response.ok) throw new Error(`UTxO query for ${address} failed: HTTP ${response.status}`);
    const body = (await response.json()) as {
      tx_hash: string;
      output_index: number;
      amount?: { unit: string; quantity: string }[];
      inline_datum?: string | null;
    }[];
    return body.map((utxo) => {
      const assets: Record<string, bigint> = {};
      for (const { unit, quantity } of utxo.amount ?? []) {
        assets[unit] = (assets[unit] ?? 0n) + BigInt(quantity);
      }
      return {
        txHash: utxo.tx_hash,
        outputIndex: utxo.output_index,
        ref: `${utxo.tx_hash}#${utxo.output_index}`,
        lovelace: assets.lovelace ?? 0n,
        assets,
        inlineDatum: utxo.inline_datum ?? null,
      };
    });
  }

  /** The chain tip, with the ledger's time for its slot. */
  async tip(): Promise<ChainTip> {
    const response = await fetch(`${this.minibfUrl}/blocks/latest`);
    if (!response.ok) throw new Error(`tip query failed: HTTP ${response.status}`);
    const slot = ((await response.json()) as { slot?: number }).slot ?? 0;
    return { slot, timeMs: this.slotTimeMs(slot) };
  }

  /** POSIX ms of the start of `slot`: what a validator reads for a bound on it. */
  slotTimeMs(slot: number): number {
    return this.slotConfig.zeroTimeMs + slot * this.slotConfig.slotLengthMs;
  }

  /** The slot whose interval holds `timeMs`. */
  slotAtTimeMs(timeMs: number): number {
    return Math.floor((timeMs - this.slotConfig.zeroTimeMs) / this.slotConfig.slotLengthMs);
  }

  /** Wait until the tip's time has reached `timeMs`. */
  async waitForChainTimeMs(timeMs: number, timeoutSeconds = 300): Promise<void> {
    const deadline = Date.now() + timeoutSeconds * 1000;
    for (;;) {
      if ((await this.tip()).timeMs >= timeMs) return;
      if (Date.now() > deadline) {
        throw new Error(`the chain did not reach ${timeMs} within ${timeoutSeconds} s`);
      }
      await sleep(1000);
    }
  }

  /**
   * Stop the node and everything it spawned, wait until its ports are free
   * again, and remove trix's state.
   */
  async stop(): Promise<void> {
    process.removeListener("exit", this.kill);
    this.signal("SIGTERM");
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && ((await portInUse(DOLOS_TRP_PORT)) || (await portInUse(DOLOS_MINIBF_PORT)))) {
      await sleep(250);
    }
    this.kill();
    rmSync(this.stateDir, { recursive: true, force: true });
    rmSync(this.configDir, { recursive: true, force: true });
  }

  private signal(signal: NodeJS.Signals): void {
    try {
      if (this.proc.pid !== undefined) process.kill(-this.proc.pid, signal);
    } catch {
      // already gone
    }
  }

  /** The last resort, also run if this process exits without `stop`. */
  private readonly kill = (): void => this.signal("SIGKILL");
}
