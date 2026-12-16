import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildEpoch, epochToJson } from "./engine/rewards.js";
import { EpochSources, MAX_FILES, sourceUrl, withoutCopies, writeEpochIndex } from "./sources.js";

const campaign = "1".repeat(56);
const epoch = (n: number, amount = 5n) =>
  buildEpoch({ campaign, epoch: n, allocations: [{ beneficiary: { kind: "key", hash: "a".repeat(56) }, amount }] });

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});
async function serve(handler: RequestListener): Promise<string> {
  server = createServer(handler);
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
/** Serve a changeable set of pages, with an ETag each. */
async function site(pages: Record<string, string>, seen: string[] = []): Promise<string> {
  return serve((req, res) => {
    const body = pages[req.url!];
    const etag = `"${body?.length}"`;
    const unchanged = body !== undefined && req.headers["if-none-match"] === etag;
    seen.push(`${req.url} ${unchanged ? 304 : body === undefined ? 404 : 200}`);
    if (body === undefined) return void res.writeHead(404).end();
    if (unchanged) return void res.writeHead(304).end();
    res.writeHead(200, { etag }).end(body);
  });
}

describe("sourceUrl", () => {
  it("takes https, and http only on this machine", () => {
    expect(sourceUrl("https://example.com/index.json").href).toBe("https://example.com/index.json");
    expect(sourceUrl("http://localhost:1/x").port).toBe("1");
    for (const bad of ["http://example.com/i.json", "file:///etc/passwd", "ftp://a/b", "index.json", "https://u:p@a.b/"]) {
      expect(() => sourceUrl(bad)).toThrow();
    }
  });
});

describe("EpochSources", () => {
  it("reads an index and its files, and only what changed the next time", async () => {
    const pages: Record<string, string> = {
      "/s/index.json": JSON.stringify({ epochs: ["c/epoch-0.json"] }),
      "/s/c/epoch-0.json": epochToJson(epoch(0)),
    };
    const seen: string[] = [];
    const sources = new EpochSources([`${await site(pages, seen)}/s/index.json`]);
    expect((await sources.read()).files.map((f) => f.epoch)).toEqual([epoch(0)]);
    pages["/s/index.json"] = JSON.stringify({ epochs: ["c/epoch-0.json", "c/epoch-1.json"] });
    pages["/s/c/epoch-1.json"] = epochToJson(epoch(1));
    const next = await sources.read();
    expect(next.problems).toEqual([]);
    expect(next.files.map((f) => f.epoch.epoch)).toEqual([0, 1]);
    expect(seen).toContain("/s/c/epoch-0.json 304");
  });

  it("keeps what it had when the site fails, and says so", async () => {
    const pages: Record<string, string> = {
      "/index.json": JSON.stringify({ epochs: ["epoch-0.json"] }),
      "/epoch-0.json": epochToJson(epoch(0)),
    };
    const sources = new EpochSources([`${await site(pages)}/index.json`]);
    await sources.read();
    delete pages["/index.json"];
    delete pages["/epoch-0.json"];
    const { files, problems } = await sources.read();
    expect(files).toHaveLength(1);
    expect(problems.map((p) => p.problem)).toEqual(["answered 404", "answered 404"]);
  });

  it("refuses a file whose leaves do not match its root, and reads the others", async () => {
    const forged = epochToJson(epoch(0)).replace(/"5"/g, '"6"');
    expect(forged).not.toBe(epochToJson(epoch(0)));
    const base = await site({ "/epoch-0.json": forged, "/epoch-1.json": epochToJson(epoch(1)) });
    const { files, problems } = await new EpochSources([`${base}/epoch-0.json`, `${base}/epoch-1.json`]).read();
    expect(files.map((f) => f.epoch.epoch)).toEqual([1]);
    expect(problems[0]!.problem).toMatch(/does not check out/);
  });

  it("follows neither redirects nor links to another site", async () => {
    const away = await serve((_, res) => res.writeHead(302, { location: "/epoch-0.json" }).end());
    expect((await new EpochSources([`${away}/epoch-1.json`]).read()).problems).toHaveLength(1);
    server!.close();
    const base = await site({ "/index.json": JSON.stringify({ epochs: ["http://169.254.169.254/epoch-0.json"] }) });
    expect((await new EpochSources([`${base}/index.json`]).read()).problems[0]!.problem).toMatch(/another site/);
  });

  it("limits how much it reads", async () => {
    const base = await site({
      "/index.json": " ".repeat((1 << 20) + 1),
      "/many/index.json": JSON.stringify({ epochs: Array(MAX_FILES + 1).fill("epoch-0.json") }),
      "/odd/index.json": "null",
    });
    const read = async (path: string) => (await new EpochSources([base + path]).read()).problems[0]!.problem;
    expect(await read("/index.json")).toMatch(/larger than 1 MB/);
    expect(await read("/many/index.json")).toMatch(/more than 500/);
    expect(await read("/odd/index.json")).toMatch(/no "epochs" list/);
  });
});

it("withoutCopies drops a second copy of an epoch, not another version of it", () => {
  const file = (path: string, amount: bigint) => ({ path, epoch: epoch(0, amount) });
  expect(withoutCopies([file("a", 5n), file("b", 5n), file("c", 6n)]).map((f) => f.path)).toEqual(["a", "c"]);
});

it("writeEpochIndex lists the epoch files, in order, relative to the index", () => {
  const dir = mkdtempSync(join(tmpdir(), "epochs-"));
  mkdirSync(join(dir, campaign));
  mkdirSync(join(dir, "notes"));
  for (const f of ["epoch-10.json", "epoch-2.json", "draft.json"]) writeFileSync(join(dir, campaign, f), "{}");
  expect(JSON.parse(readFileSync(writeEpochIndex(dir), "utf-8"))).toEqual({
    epochs: [`${campaign}/epoch-2.json`, `${campaign}/epoch-10.json`],
  });
});
