import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BASE_HEADERS, KEY_HEADER, type Limiter, proxy, type ProxyOptions, UPSTREAM_BASE } from "./proxy.ts";
import { MAX_TX_BYTES } from "./routes.ts";

/** A made-up key for the tests. */
const KEY = "test_key-0123456789";
const SITE = "https://sluice.example";
const TX = "ab".repeat(32);

type Call = { url: string; init: RequestInit };

/** A stand-in for upstream that records each request and gives `answer`. */
function upstream(answer: () => Response): { calls: Call[]; options: ProxyOptions; logs: string[] } {
  const calls: Call[] = [];
  const logs: string[] = [];
  const options: ProxyOptions = {
    key: KEY,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return answer();
    },
    log: (line) => logs.push(line),
  };
  return { calls, options, logs };
}

function submit(body: RequestInit["body"], type = "application/cbor"): Request {
  return new Request(`${SITE}/chain/tx/submit`, {
    method: "POST",
    headers: { "content-type": type },
    body,
    duplex: "half",
  });
}

describe("the chain proxy", () => {
  it("forwards an allowed read with the key in a header, and nothing of the visitor's", async () => {
    const { calls, options, logs } = upstream(() => Response.json({ slot: 141_307_351 }));
    const request = new Request(`${SITE}/chain/blocks/latest`, {
      headers: { cookie: "session=1", authorization: "Bearer theirs", project_id: "theirs" },
    });
    const response = await proxy(request, options);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { slot: 141_307_351 });
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${UPSTREAM_BASE}blocks/latest`);
    assert.ok(!calls[0].url.includes(KEY));
    assert.deepEqual(calls[0].init.headers, { accept: "application/json", [KEY_HEADER]: KEY });
    assert.equal(calls[0].init.redirect, "manual");
    assert.ok(logs.length === 1 && !logs[0].includes(KEY));
  });

  it("refuses what is not on the list without asking upstream", async () => {
    const { calls, options } = upstream(() => Response.json({}));
    const unknown = await proxy(new Request(`${SITE}/chain/accounts/stake_test1qq`), options);
    assert.equal(unknown.status, 404);
    const wrongMethod = await proxy(new Request(`${SITE}/chain/blocks/latest`, { method: "DELETE" }), options);
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get("allow"), "GET");
    assert.equal(calls.length, 0);
  });

  it("forwards a transaction of up to 16,384 bytes, and no larger", async () => {
    const { calls, options } = upstream(() => Response.json(TX));
    assert.equal((await proxy(submit(new Uint8Array(MAX_TX_BYTES + 1)), options)).status, 413);

    // The same without a declared length: reading stops at the cap.
    const chunks = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10_000));
        controller.enqueue(new Uint8Array(10_000));
        controller.close();
      },
    });
    assert.equal((await proxy(submit(chunks), options)).status, 413);
    assert.equal(calls.length, 0);

    const fits = await proxy(submit(new Uint8Array(MAX_TX_BYTES)), options);
    assert.equal(fits.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${UPSTREAM_BASE}tx/submit`);
    assert.equal((calls[0].init.body as Uint8Array).byteLength, MAX_TX_BYTES);
    assert.deepEqual(calls[0].init.headers, {
      accept: "application/json",
      [KEY_HEADER]: KEY,
      "content-type": "application/cbor",
    });
  });

  it("wants the media type each write takes", async () => {
    const { calls, options } = upstream(() => Response.json(TX));
    assert.equal((await proxy(submit("00", "text/plain"), options)).status, 415);
    assert.equal(calls.length, 0);
  });

  it("blanks the key out of upstream errors, and turns redirects into 502", async () => {
    const leaky = upstream(
      () => new Response(`{"message":"no project for ${KEY}"}`, { status: 400 }),
    );
    const failed = await proxy(new Request(`${SITE}/chain/txs/${TX}`), leaky.options);
    assert.equal(failed.status, 400);
    const text = await failed.text();
    assert.ok(!text.includes(KEY) && text.includes("[redacted]"));

    const moved = upstream(
      () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/api/v0/" } }),
    );
    const redirect = await proxy(new Request(`${SITE}/chain/txs/${TX}`), moved.options);
    assert.equal(moved.calls.length, 1);
    assert.equal(redirect.status, 502);
    assert.equal(redirect.headers.get("location"), null);
    assert.ok(!(await redirect.text()).includes(KEY));
  });

  it("marks every answer as data: nothing in one may run, be sniffed, be framed or be stored", async () => {
    // Whatever upstream says of itself, even that it is a page with a policy of its own.
    const page = upstream(
      () =>
        new Response("<script>alert(1)</script>", {
          status: 400,
          headers: { "content-type": "text/html", "content-security-policy": "default-src *", "set-cookie": "a=1" },
        }),
    );
    const answers = [
      await proxy(new Request(`${SITE}/chain/blocks/latest`), upstream(() => Response.json({})).options),
      await proxy(new Request(`${SITE}/chain/txs/${TX}`), page.options),
      await proxy(new Request(`${SITE}/chain/accounts/stake_test1qq`), page.options),
      await proxy(new Request(`${SITE}/chain/blocks/latest`), { ...page.options, key: undefined }),
    ];
    assert.deepEqual(
      answers.map((answer) => answer.status),
      [200, 400, 404, 503],
    );
    for (const answer of answers) {
      for (const [name, value] of Object.entries(BASE_HEADERS)) {
        assert.equal(answer.headers.get(name), value, `${answer.status}: ${name}`);
      }
      assert.equal(answer.headers.get("set-cookie"), null);
    }
    assert.equal(BASE_HEADERS["content-security-policy"], "default-src 'none'; frame-ancestors 'none'");
  });

  it("keeps a failed fetch's message out of the answer and the log", async () => {
    const logs: string[] = [];
    const response = await proxy(new Request(`${SITE}/chain/blocks/latest`), {
      key: KEY,
      fetch: async () => {
        throw new TypeError(`could not send ${KEY_HEADER}: ${KEY}`);
      },
      log: (line) => logs.push(line),
    });
    assert.equal(response.status, 502);
    assert.ok(!(await response.text()).includes(KEY));
    assert.ok(logs.every((line) => !line.includes(KEY)));
  });

  it("says when it has no usable key, without asking upstream", async () => {
    for (const key of [undefined, "", "two\r\nlines", "bad.host/name"]) {
      const { calls, options } = upstream(() => Response.json({}));
      const response = await proxy(new Request(`${SITE}/chain/blocks/latest`), { ...options, key });
      assert.equal(response.status, 503, String(key));
      assert.equal(calls.length, 0);
    }
  });

  it("limits each visitor by address", async () => {
    const asked: string[] = [];
    const limiter: Limiter = {
      limit: async ({ key }) => {
        asked.push(key);
        return { success: asked.length <= 1 };
      },
    };
    const { calls, options } = upstream(() => Response.json({}));
    const request = () => new Request(`${SITE}/chain/blocks/latest`, { headers: { "cf-connecting-ip": "203.0.113.7" } });
    assert.equal((await proxy(request(), { ...options, limiter })).status, 200);
    const limited = await proxy(request(), { ...options, limiter });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    assert.deepEqual(asked, ["203.0.113.7", "203.0.113.7"]);
    assert.equal(calls.length, 1);
  });
});
