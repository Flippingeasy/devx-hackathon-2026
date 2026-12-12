import { describe, expect, it } from "vitest";

import { Unanswered, withDeadlines, within } from "./deadline.js";

/** A promise nothing ever settles: a request the other side never answers. */
const never = <T>() => new Promise<T>(() => {});

/** A stand-in provider that counts its calls and can be told not to answer. */
class Provider {
  url = "http://devnet.example";
  calls: string[] = [];
  /** How many of the next reads go unanswered. */
  silentReads = 0;

  async fetchTip(): Promise<number> {
    this.calls.push("fetchTip");
    if (this.silentReads > 0) {
      this.silentReads -= 1;
      return never();
    }
    return 42;
  }

  async get(path: string): Promise<string> {
    this.calls.push(`get ${path}`);
    return `${this.url}/${path}`;
  }

  async submitTx(tx: string): Promise<string> {
    this.calls.push(`submitTx ${tx}`);
    return never();
  }

  async fetchMissing(): Promise<never> {
    this.calls.push("fetchMissing");
    throw new Error("404 from the indexer");
  }

  label(): string {
    return `provider at ${this.url}`;
  }
}

describe("within", () => {
  it("gives the answer when it comes in time", async () => {
    await expect(within(Promise.resolve("ok"), 50, "a read")).resolves.toBe("ok");
  });

  it("passes a failure on unchanged", async () => {
    await expect(within(Promise.reject(new Error("refused")), 50, "a read")).rejects.toThrow("refused");
  });

  it("names what was not answered, and for how long", async () => {
    const outcome = within(never(), 20, "fetchTip");
    await expect(outcome).rejects.toBeInstanceOf(Unanswered);
    await expect(outcome).rejects.toThrow("fetchTip was not answered within 0.02s");
  });
});

describe("withDeadlines", () => {
  it("leaves answered calls, plain properties and plain methods as they are", async () => {
    const provider = new Provider();
    const guarded = withDeadlines(provider, { ms: 20 });
    expect(guarded).toBeInstanceOf(Provider);
    expect(guarded.url).toBe("http://devnet.example");
    expect(guarded.label()).toBe("provider at http://devnet.example");
    await expect(guarded.fetchTip()).resolves.toBe(42);
    await expect(guarded.get("blocks/latest")).resolves.toBe("http://devnet.example/blocks/latest");
    expect(provider.calls).toEqual(["fetchTip", "get blocks/latest"]);
  });

  it("asks again for a read that was not answered", async () => {
    const provider = new Provider();
    provider.silentReads = 2;
    await expect(withDeadlines(provider, { ms: 20 }).fetchTip()).resolves.toBe(42);
    expect(provider.calls).toEqual(["fetchTip", "fetchTip", "fetchTip"]);
  });

  it("gives up on a read after the tries it was given", async () => {
    const provider = new Provider();
    provider.silentReads = 5;
    await expect(withDeadlines(provider, { ms: 20, readTries: 2 }).fetchTip()).rejects.toBeInstanceOf(Unanswered);
    expect(provider.calls).toEqual(["fetchTip", "fetchTip"]);
  });

  it("asks once for anything that is not a read, since it may have gone through", async () => {
    const provider = new Provider();
    await expect(withDeadlines(provider, { ms: 20 }).submitTx("84a4")).rejects.toThrow(
      "submitTx was not answered within 0.02s",
    );
    expect(provider.calls).toEqual(["submitTx 84a4"]);
  });

  it("does not ask again when the provider itself reports a failure", async () => {
    const provider = new Provider();
    await expect(withDeadlines(provider, { ms: 20 }).fetchMissing()).rejects.toThrow("404 from the indexer");
    expect(provider.calls).toEqual(["fetchMissing"]);
  });
});
