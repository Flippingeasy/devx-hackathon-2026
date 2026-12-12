// The chain proxy: forwards the web app's requests under /chain/ to Demeter's
// Blockfrost-compatible preprod API and adds the site's key, in a header, so
// no address ever holds it. The key is never sent to the browser, never
// written to a log, and never echoed: error bodies from upstream have it
// blanked out.

import { route } from "./routes.ts";

/** Demeter's Blockfrost-compatible API on preprod. */
export const UPSTREAM_BASE = "https://cardano-preprod.blockfrost-m1.demeter.run/api/v0/";

/** The request header Demeter reads the key from. */
export const KEY_HEADER = "dmtr-api-key";

/** A Demeter key is letters, digits, "_" and "-": nothing that could break out of a header. */
const KEY_SHAPE = /^[A-Za-z0-9_-]{1,200}$/;

/** The part of the Workers rate limiting binding the proxy uses. */
export type Limiter = { limit(options: { key: string }): Promise<{ success: boolean }> };

export type ProxyOptions = {
  /** The Demeter key, from the Worker secret DEMETER_API_KEY. */
  key: string | undefined;
  /** Requests per visitor; none in tests. */
  limiter?: Limiter;
  /** How to reach upstream; the global fetch unless a test gives another. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** Where to log one line per request; console.log by default. */
  log?: (line: string) => void;
};

/**
 * On every response the Worker writes itself. They are data for the app's own
 * requests, so if a browser is ever sent to one, nothing in it may run, load
 * or be framed. The static files get their headers from ../_headers.
 */
export const BASE_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
};

function plain(status: number, message: string, extra: Record<string, string> = {}): Response {
  return new Response(`${message}\n`, {
    status,
    headers: { ...BASE_HEADERS, "content-type": "text/plain; charset=utf-8", ...extra },
  });
}

/** The body, or null when it is larger than `maxBytes`; reading stops there. */
async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** `text` with every occurrence of the key replaced. */
function redact(text: string, key: string): string {
  return text.split(key).join("[redacted]");
}

export async function proxy(request: Request, options: ProxyOptions): Promise<Response> {
  const log = options.log ?? ((line: string) => console.log(line));
  const started = Date.now();
  const url = new URL(request.url);
  const decision = route(request.method, url.pathname, url.search);
  if (!decision.forward) {
    log(JSON.stringify({ proxy: "refused", method: request.method, status: decision.status }));
    return decision.status === 405
      ? plain(405, "This method is not allowed here.", { allow: decision.allow })
      : plain(404, "Not found.");
  }

  const key = options.key?.trim();
  if (!key || !KEY_SHAPE.test(key)) {
    log(JSON.stringify({ proxy: decision.name, status: 503, problem: "no usable DEMETER_API_KEY" }));
    return plain(503, "The chain proxy is not set up on this site.");
  }

  if (options.limiter) {
    const visitor = request.headers.get("cf-connecting-ip") ?? "unknown";
    const { success } = await options.limiter.limit({ key: visitor });
    if (!success) {
      log(JSON.stringify({ proxy: decision.name, status: 429 }));
      return plain(429, "Too many requests from this address. Wait a minute and try again.", { "retry-after": "60" });
    }
  }

  // Only what the API needs goes upstream: the site's key, and no cookies, no
  // client credentials, no other headers of the visitor's.
  const headers: Record<string, string> = { accept: "application/json", [KEY_HEADER]: key };
  let body: Uint8Array | undefined;
  if (decision.body) {
    const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (type !== decision.body.type) {
      log(JSON.stringify({ proxy: decision.name, status: 415 }));
      return plain(415, `Send ${decision.body.type}.`);
    }
    const declared = Number(request.headers.get("content-length") ?? "0");
    const read = declared > decision.body.maxBytes ? null : await readCapped(request.body, decision.body.maxBytes);
    if (read === null) {
      log(JSON.stringify({ proxy: decision.name, status: 413 }));
      return plain(413, `The body is larger than ${decision.body.maxBytes} bytes.`);
    }
    body = read;
    headers["content-type"] = decision.body.type;
  }

  let answer: Response;
  try {
    answer = await (options.fetch ?? fetch)(UPSTREAM_BASE + decision.path, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
    });
  } catch (error) {
    // Only the error's type is logged: its message is not the proxy's to vouch for.
    log(JSON.stringify({ proxy: decision.name, status: 502, error: error instanceof Error ? error.name : "unknown" }));
    return plain(502, "The chain provider could not be reached.");
  }

  const ms = Date.now() - started;
  if (answer.status >= 300 && answer.status < 400) {
    // A redirect is never followed: the key must not travel to another address.
    log(JSON.stringify({ proxy: decision.name, status: 502, upstream: answer.status, ms }));
    return plain(502, "The chain provider answered with a redirect.");
  }

  log(JSON.stringify({ proxy: decision.name, status: answer.status, ms }));
  const responseHeaders = {
    ...BASE_HEADERS,
    "content-type": answer.headers.get("content-type") ?? "application/json",
  };
  if (answer.ok) return new Response(answer.body, { status: answer.status, headers: responseHeaders });
  return new Response(redact(await answer.text(), key), { status: answer.status, headers: responseHeaders });
}
