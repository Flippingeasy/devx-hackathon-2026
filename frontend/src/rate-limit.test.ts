import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FIRST_PAUSE_MS,
  guardProvider,
  isRateLimited,
  LONGEST_PAUSE_MS,
  onRateLimitChange,
  RateLimitError,
  rateLimitOf,
} from "./rate-limit";

/** An HTTP error as Mesh's providers throw it: JSON text with the response's data, headers and status. */
const httpError = (status: number, headers: Record<string, string> = {}) =>
  JSON.stringify({ data: status === 429 ? "Exceeded Tier Limit" : "oops", headers, status });

const START = Date.UTC(2026, 11, 11, 12, 0, 0);

/** A provider whose `fetchTip` answers from a script of outcomes. */
function scriptedProvider(outcomes: Array<"ok" | "429" | "500">) {
  const calls = { count: 0 };
  const provider = {
    calls,
    network: "preprod",
    async fetchTip(): Promise<string> {
      const outcome = outcomes[calls.count++] ?? "ok";
      if (outcome === "429") throw httpError(429);
      if (outcome === "500") throw httpError(500);
      return "tip";
    },
    describe(): string {
      return "a plain method";
    },
    /** Like a provider's HTTP client: callable, with properties of its own. */
    client: Object.assign(() => "called", { defaults: { baseURL: "https://example.invalid" } }),
  };
  return provider;
}

describe("rate limits", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("knows a 429 when it sees one", () => {
    expect(isRateLimited(httpError(429))).toBe(true);
    expect(isRateLimited(new Error(httpError(429)))).toBe(true);
    expect(isRateLimited(httpError(500))).toBe(false);
    expect(isRateLimited({ status: 429 })).toBe(true);
    expect(isRateLimited({ response: { status: 429 } })).toBe(true);
    expect(isRateLimited(new Error("Request failed with status code 429"))).toBe(true);
    expect(isRateLimited(new Error("Exceeded Tier Limit"))).toBe(true);
    expect(isRateLimited(new Error("UTxO 4290ab#1 not found"))).toBe(false);
  });

  it("stops asking after a 429, and doubles the pause while the limit holds", async () => {
    const raw = scriptedProvider(["429", "429", "ok"]);
    const provider = guardProvider(raw, "koios", "Koios");
    const heard = vi.fn();
    onRateLimitChange(provider, heard);

    await expect(provider.fetchTip()).rejects.toBeInstanceOf(RateLimitError);
    expect(rateLimitOf(provider)).toEqual({ kind: "koios", until: START + FIRST_PAUSE_MS });
    expect(heard).toHaveBeenCalledTimes(1);

    // Within the pause nothing reaches the provider.
    vi.setSystemTime(START + FIRST_PAUSE_MS - 1);
    await expect(provider.fetchTip()).rejects.toThrow("Koios rate limit reached");
    expect(raw.calls.count).toBe(1);

    // Once it ends, one request tries again; another 429 doubles the pause.
    vi.setSystemTime(START + FIRST_PAUSE_MS);
    await expect(provider.fetchTip()).rejects.toBeInstanceOf(RateLimitError);
    expect(raw.calls.count).toBe(2);
    expect(rateLimitOf(provider)?.until).toBe(START + 3 * FIRST_PAUSE_MS);

    // An answer ends the limit.
    vi.setSystemTime(START + 3 * FIRST_PAUSE_MS);
    await expect(provider.fetchTip()).resolves.toBe("tip");
    expect(rateLimitOf(provider)).toBeNull();
    expect(heard).toHaveBeenCalledTimes(3);
  });

  it("never pauses longer than the longest pause, unless the provider asks for more", async () => {
    const raw = scriptedProvider(Array(12).fill("429"));
    const provider = guardProvider(raw, "koios", "Koios");
    let now = START;
    for (let i = 0; i < 10; i++) {
      await provider.fetchTip().catch(() => undefined);
      now = rateLimitOf(provider)?.until ?? now;
      vi.setSystemTime(now);
    }
    const last = rateLimitOf(provider);
    await provider.fetchTip().catch(() => undefined);
    expect((rateLimitOf(provider)?.until ?? 0) - (last?.until ?? 0)).toBe(LONGEST_PAUSE_MS);

    const told = guardProvider(
      {
        async fetchTip(): Promise<string> {
          throw httpError(429, { "retry-after": "7200" });
        },
      },
      "blockfrost",
      "Blockfrost",
    );
    vi.setSystemTime(START);
    await told.fetchTip().catch(() => undefined);
    expect(rateLimitOf(told)?.until).toBe(START + 7_200_000);
  });

  it("leaves other errors and plain methods alone", async () => {
    const raw = scriptedProvider(["500"]);
    const provider = guardProvider(raw, "koios", "Koios");
    await expect(provider.fetchTip()).rejects.toBe(httpError(500));
    expect(rateLimitOf(provider)).toBeNull();
    expect(provider.describe()).toBe("a plain method");
    expect(provider.network).toBe("preprod");
    expect(provider.fetchTip).toBe(provider.fetchTip);
    expect(provider.client).toBe(raw.client);
    expect(provider.client.defaults.baseURL).toBe("https://example.invalid");
  });

  it("does not let an answer to an older request end a newer pause", async () => {
    let release: (value: string) => void = () => undefined;
    const slow = new Promise<string>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const provider = guardProvider(
      {
        fetchTip(): Promise<string> {
          calls += 1;
          return calls === 1 ? slow : Promise.reject(httpError(429));
        },
      },
      "koios",
      "Koios",
    );
    const older = provider.fetchTip();
    await expect(provider.fetchTip()).rejects.toBeInstanceOf(RateLimitError);
    release("tip");
    await expect(older).resolves.toBe("tip");
    expect(rateLimitOf(provider)).not.toBeNull();
  });
});
