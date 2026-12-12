import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

// The headers on the site's static files (../_headers), and the page they are
// written for. The Worker's own responses are covered in ./proxy.test.ts.

const HOSTING = join(import.meta.dirname, "..");
const SOURCE = readFileSync(join(HOSTING, "_headers"), "utf8");
/** The site as `just build` leaves it; absent until then. */
const SITE = join(HOSTING, "site");

/** A _headers file's rules: each path with its headers, names in lower case. */
function rules(text: string): Map<string, Map<string, string>> {
  const all = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined;
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      current = new Map();
      all.set(line.trim(), current);
      continue;
    }
    const colon = line.indexOf(":");
    assert.ok(current !== undefined && colon > 0, `not a header line: ${line}`);
    current.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return all;
}

/** A policy's directives: each name with its sources. */
function directives(policy: string): Record<string, string[]> {
  const all: Record<string, string[]> = {};
  for (const part of policy.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) all[name] = sources;
  }
  return all;
}

describe("the static files' headers", () => {
  const all = rules(SOURCE);
  const headers = all.get("/*") ?? new Map<string, string>();

  it("are one rule for every file, within Cloudflare's limits", () => {
    assert.deepEqual([...all.keys()], ["/*"]);
    // A line of _headers may hold 2,000 characters.
    for (const line of SOURCE.split("\n")) assert.ok(line.length <= 2000, line.slice(0, 60));
  });

  it("let the page run its own scripts only, and say where it may reach", () => {
    assert.deepEqual(directives(headers.get("content-security-policy") ?? ""), {
      // Anything not named below is refused: frames, fonts, media, workers, plugins.
      "default-src": ["'none'"],
      // The site's own files: no inline script, no eval, no other host.
      // libsodium and blake2b-wasm in the bundle compile WebAssembly.
      "script-src": ["'self'", "'wasm-unsafe-eval'"],
      // The one stylesheet. React sets inline styles through the style object, which this allows.
      "style-src": ["'self'"],
      // The favicon; wallet icons and one arrow in the stylesheet are data: URLs.
      "img-src": ["'self'", "data:"],
      // The proxy and the files on this origin; a provider the visitor chose
      // under "Change provider"; an epoch file loaded by URL on the Claim page.
      "connect-src": ["'self'", "https:"],
      "base-uri": ["'none'"],
      // Every form is handled in the page.
      "form-action": ["'none'"],
      "frame-ancestors": ["'none'"],
    });
  });

  it("carry the usual protections beside the policy", () => {
    assert.equal(headers.get("x-content-type-options"), "nosniff");
    assert.equal(headers.get("x-frame-options"), "DENY");
    assert.equal(headers.get("referrer-policy"), "no-referrer");
    assert.match(headers.get("strict-transport-security") ?? "", /^max-age=\d{8,}$/);
    assert.equal(headers.get("permissions-policy"), "camera=(), geolocation=(), microphone=(), payment=()");
    assert.equal(headers.size, 6);
  });
});

describe("the built site", { skip: existsSync(SITE) ? false : "run `just build` first" }, () => {
  it("holds the headers file as it is written here", () => {
    assert.equal(readFileSync(join(SITE, "_headers"), "utf8"), SOURCE);
  });

  it("has a page that loads nothing the policy refuses", () => {
    const page = readFileSync(join(SITE, "index.html"), "utf8");
    // No inline script, style or event handler, which script-src and style-src 'self' would stop.
    const scripts = [...page.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length > 0);
    for (const [, attributes, body] of scripts) {
      assert.match(attributes, /\bsrc="\/[^/"][^"]*"/);
      assert.equal(body.trim(), "");
    }
    assert.doesNotMatch(page, /<style\b|\sstyle\s*=|\son[a-z]+\s*=/i);
    // Every file the page names is on its own origin.
    const named = [...page.matchAll(/\s(?:src|href)="([^"]*)"/g)].map((m) => m[1]);
    assert.ok(named.length >= 3);
    for (const url of named) assert.match(url, /^\/[^/]/, url);
  });
});
