import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MAX_EVALUATE_BYTES, MAX_TX_BYTES, type Route, route } from "./routes.ts";

/** A made-up preprod address: the addr_test prefix and bech32 characters. */
const ADDRESS = `addr_test1${"qpzry9x8gf2tvdw0s3jn54khce6mua7l".repeat(3)}`;
const UNIT = `${"cd".repeat(28)}4d494e`;
const TX = "ab".repeat(32);
const SCRIPT = "ef".repeat(28);

function forwarded(method: string, pathname: string, search = ""): Extract<Route, { forward: true }> {
  const result = route(method, pathname, search);
  assert.ok(result.forward, `${method} ${pathname}${search} should be forwarded`);
  return result;
}

function refused(method: string, pathname: string, search = ""): number {
  const result = route(method, pathname, search);
  assert.ok(!result.forward, `${method} ${pathname}${search} should be refused`);
  return result.status;
}

describe("the chain proxy's allowlist", () => {
  it("forwards every request the app makes, path and page as given", () => {
    assert.equal(
      forwarded("GET", `/chain/addresses/${ADDRESS}/utxos`, "?page=1").path,
      `addresses/${ADDRESS}/utxos?page=1`,
    );
    assert.equal(
      forwarded("GET", `/chain/addresses/${ADDRESS}/utxos/${UNIT}`, "?page=12").path,
      `addresses/${ADDRESS}/utxos/${UNIT}?page=12`,
    );
    assert.equal(forwarded("GET", `/chain/txs/${TX}`).path, `txs/${TX}`);
    assert.equal(forwarded("GET", `/chain/txs/${TX}/utxos`).path, `txs/${TX}/utxos`);
    assert.equal(forwarded("GET", "/chain/blocks/latest").name, "latest-block");
    assert.equal(forwarded("GET", "/chain/epochs/latest/parameters").name, "parameters");
    assert.equal(forwarded("GET", "/chain/epochs/271/parameters").name, "parameters");
    for (const suffix of ["", "/cbor", "/json"]) forwarded("GET", `/chain/scripts/${SCRIPT}${suffix}`);
  });

  it("forwards only two writes, each with its media type and size cap", () => {
    assert.deepEqual(forwarded("POST", "/chain/tx/submit").body, { type: "application/cbor", maxBytes: MAX_TX_BYTES });
    assert.deepEqual(forwarded("POST", "/chain/utils/txs/evaluate/utxos").body, {
      type: "application/json",
      maxBytes: MAX_EVALUATE_BYTES,
    });
    assert.equal(forwarded("GET", "/chain/blocks/latest").body, undefined);
  });

  it("answers 404 for the rest of the API", () => {
    for (const path of [
      "/chain",
      "/chain/",
      "/chain/health",
      "/chain/network",
      "/chain/accounts/stake_test1uqpzry9x8gf2tvdw0s3jn54khce6mua7l",
      `/chain/addresses/${ADDRESS}`,
      `/chain/addresses/${ADDRESS}/transactions`,
      `/chain/assets/${UNIT}`,
      `/chain/assets/${UNIT}/addresses`,
      `/chain/blocks/${TX}`,
      "/chain/epochs/latest",
      `/chain/txs/${TX}/cbor`,
      `/chain/txs/${TX}/metadata`,
      `/chain/scripts/datum/${TX}`,
      `/chain/scripts/${SCRIPT}/redeemers`,
      "/chain/utils/txs/evaluate",
      "/chain/ipfs/add",
      "/chain/blocks/latest/",
      "/chain//blocks/latest",
    ]) {
      assert.equal(refused("GET", path), 404, path);
    }
  });

  it("refuses mainnet addresses and anything not written as the API writes it", () => {
    assert.equal(refused("GET", `/chain/addresses/addr1${ADDRESS.slice(10)}/utxos`), 404);
    assert.equal(refused("GET", `/chain/addresses/${ADDRESS}b/utxos`), 404);
    assert.equal(refused("GET", `/chain/txs/${TX.toUpperCase()}`), 404);
    assert.equal(refused("GET", `/chain/txs/${TX.slice(2)}`), 404);
    assert.equal(refused("GET", `/chain/addresses/${ADDRESS}%2Futxos`), 404);
    assert.equal(refused("GET", "/chain/blocks/%2e%2e/latest"), 404);
  });

  it("allows a query string only as ?page=N on UTxO lists", () => {
    const utxos = `/chain/addresses/${ADDRESS}/utxos`;
    for (const search of ["?count=100", "?page=0", "?page=1&order=desc", "?page=x", "?page=99999"]) {
      assert.equal(refused("GET", utxos, search), 404, search);
    }
    assert.equal(refused("GET", "/chain/blocks/latest", "?page=1"), 404);
    assert.equal(refused("POST", "/chain/tx/submit", "?page=1"), 404);
  });

  it("answers 405 for another method on a known path, naming the one allowed", () => {
    assert.deepEqual(route("POST", "/chain/blocks/latest", ""), { forward: false, status: 405, allow: "GET" });
    assert.deepEqual(route("GET", "/chain/tx/submit", ""), { forward: false, status: 405, allow: "POST" });
    for (const method of ["PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      assert.equal(refused(method, `/chain/txs/${TX}`), 405, method);
    }
  });

  it("only answers under /chain/", () => {
    assert.equal(refused("GET", "/blocks/latest"), 404);
    assert.equal(refused("GET", "/chainblocks/latest"), 404);
    assert.equal(refused("GET", "/api/v0/blocks/latest"), 404);
  });
});
