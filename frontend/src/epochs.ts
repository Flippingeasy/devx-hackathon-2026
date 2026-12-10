// Epoch files: the leaves an operator publishes for one epoch of a campaign,
// with their proofs, as the off-chain library writes them (`epochToJson`). The
// Claim page reads them from public/epochs/ (listed at /epochs/index.json),
// from a URL, or from a file on disk, and parses them with the library's
// `epochFromJson`.

import { type Epoch, epochFromJson } from "devx-hackathon-2026-off-chain";

export type { EpochLeaf, EpochShard } from "devx-hackathon-2026-off-chain";

/** An epoch file, with where it was loaded from to show and to tell files apart. */
export type EpochFile = Epoch & { source: string };

export class EpochFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EpochFileError";
  }
}

export function parseEpochFile(text: string, source: string): EpochFile {
  try {
    return { ...epochFromJson(text), source };
  } catch (error) {
    const reason = error instanceof SyntaxError ? "not JSON" : error instanceof Error ? error.message : String(error);
    throw new EpochFileError(`${source}: ${reason}`);
  }
}

/** The epoch files in public/epochs, as URLs. */
export async function listEpochFiles(): Promise<string[]> {
  const response = await fetch("/epochs/index.json", { cache: "no-store" });
  if (!response.ok) return [];
  const body = (await response.json()) as { files?: unknown };
  return Array.isArray(body.files)
    ? body.files.filter((name): name is string => typeof name === "string").map((name) => `/epochs/${name}`)
    : [];
}

export async function fetchEpochFile(url: string): Promise<EpochFile> {
  let response: Response;
  try {
    response = await fetch(url, { cache: "no-store" });
  } catch {
    throw new EpochFileError(`Could not reach ${url}`);
  }
  if (!response.ok) throw new EpochFileError(`${url} answered ${response.status}`);
  return parseEpochFile(await response.text(), url);
}

export async function readEpochFile(file: File): Promise<EpochFile> {
  return parseEpochFile(await file.text(), file.name);
}
