import { readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { epochFromJson, verifyEpoch } from "./engine/rewards.js";
import type { EpochFile } from "./keeper.js";

// Where a keeper gets epoch files it does not have: from whoever publishes
// them, over HTTPS. A source is the address of one epoch file or of an index,
// `{ "epochs": ["<campaign>/epoch-0.json", …] }`, which `epoch-post` writes
// beside the files (epochs/index.json), so publishing that folder is enough.
//
// A source is not trusted with anything: a claim pays only leaves the root on
// chain commits to, whatever a file says. What a bad source could do is waste a
// keeper's time, memory or fees, hence the limits here, the check of every
// file before it is used, and `--min-net`.

/** The index `epoch-post` keeps in the epochs folder. */
export const INDEX_FILE = "index.json";

const MAX_INDEX_BYTES = 1 << 20;
/** An epoch of 16 full shards, with its proofs, stays below this. */
const MAX_EPOCH_BYTES = 96 << 20;
/** Epoch files taken from one source. */
export const MAX_FILES = 500;
const TIMEOUT_MS = 60_000;

/** A source's address, or an error: HTTPS only, except on this machine. */
export function sourceUrl(text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`Not a web address: ${text}`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error(`An epoch source needs https: ${text}`);
  }
  if (url.username !== "" || url.password !== "") throw new Error("An epoch source's address holds no credentials");
  return url;
}

/** Write the index of every epoch file in `dir`, for publishing the folder as it is. */
export function writeEpochIndex(dir: string): string {
  const epochs = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^[0-9a-f]{56}$/.test(d.name))
    .flatMap((d) =>
      readdirSync(join(dir, d.name))
        .filter((f) => /^epoch-\d+\.json$/.test(f))
        .map((f) => `${d.name}/${f}`),
    )
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const path = join(dir, INDEX_FILE);
  writeFileSync(`${path}.tmp`, `${JSON.stringify({ epochs }, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
  return path;
}

type Cached = { etag?: string; file: EpochFile };
export type SourceProblem = { path: string; problem: string };

/**
 * Reads epoch files from `urls`, again on every `read`. A file that cannot be
 * read this time is served as it last was, and the problem is reported.
 */
export class EpochSources {
  private readonly urls: URL[];
  /** The files last read, by address; and each index's last list. */
  private readonly files = new Map<string, Cached>();
  private readonly lists = new Map<string, URL[]>();

  constructor(
    urls: string[],
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.urls = urls.map(sourceUrl);
  }

  async read(): Promise<{ files: EpochFile[]; problems: SourceProblem[] }> {
    const problems: SourceProblem[] = [];
    const wanted = new Map<string, URL>();
    for (const url of this.urls) {
      let list: URL[];
      if (/epoch-\d+\.json$/.test(url.pathname)) {
        list = [url];
      } else {
        try {
          list = await this.index(url);
          this.lists.set(url.href, list);
        } catch (err) {
          problems.push({ path: url.href, problem: text(err) });
          list = this.lists.get(url.href) ?? [];
        }
      }
      for (const file of list) wanted.set(file.href, file);
    }
    for (const known of [...this.files.keys()]) if (!wanted.has(known)) this.files.delete(known);
    const files: EpochFile[] = [];
    for (const [href, url] of wanted) {
      try {
        await this.epoch(url);
      } catch (err) {
        problems.push({ path: href, problem: text(err) });
      }
      const cached = this.files.get(href);
      if (cached !== undefined) files.push(cached.file);
    }
    return { files, problems };
  }

  private async index(url: URL): Promise<URL[]> {
    const { body } = await this.get(url, MAX_INDEX_BYTES);
    const json = JSON.parse(body!) as { epochs?: unknown } | null;
    if (!Array.isArray(json?.epochs)) throw new Error('not an index: it has no "epochs" list');
    if (json.epochs.length > MAX_FILES) throw new Error(`the index lists more than ${MAX_FILES} files`);
    return json.epochs.map((entry) => {
      if (typeof entry !== "string") throw new Error("the index lists something that is not a file");
      const file = new URL(entry, url);
      // Not a way to have an operator's server ask others for something.
      if (file.origin !== url.origin) throw new Error(`the index points to another site: ${file.origin}`);
      return file;
    });
  }

  private async epoch(url: URL): Promise<void> {
    const known = this.files.get(url.href);
    const { body, etag } = await this.get(url, MAX_EPOCH_BYTES, known?.etag);
    if (body === undefined) return; // not changed
    const epoch = epochFromJson(body);
    const { problems } = verifyEpoch(epoch);
    if (problems.length > 0) throw new Error(`the file does not check out: ${problems[0]}`);
    this.files.set(url.href, { file: { path: url.href, epoch }, ...(etag !== undefined && { etag }) });
  }

  private async get(url: URL, limit: number, etag?: string): Promise<{ body?: string; etag?: string }> {
    const response = await this.fetcher(url, {
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...(etag !== undefined && { headers: { "if-none-match": etag } }),
    });
    if (response.status === 304 && etag !== undefined) return {};
    if (!response.ok || response.body === null) {
      await response.body?.cancel();
      throw new Error(`answered ${response.status}`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > limit) throw new Error(`larger than ${limit >> 20} MB`);
      chunks.push(chunk);
    }
    const tag = response.headers.get("etag");
    return { body: Buffer.concat(chunks).toString("utf-8"), ...(tag !== null && { etag: tag }) };
  }
}

/** `files` without a second copy of the same epoch, wherever it came from. */
export function withoutCopies(files: EpochFile[]): EpochFile[] {
  const seen = new Set<string>();
  return files.filter(({ epoch }) => {
    const key = [epoch.campaign.toLowerCase(), epoch.epoch, ...epoch.shards.map((s) => `${s.shard}:${s.root}`)].join(" ");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function text(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  // fetch says only "fetch failed"; the reason is its cause.
  return err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;
}
