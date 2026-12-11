import { describe, expect, it } from "vitest";

import { errorMessage } from "./tx";

describe("errorMessage", () => {
  it("explains a wallet extension that restarted under the page", () => {
    // What Mesh's BrowserWallet throws when the extension's channel is gone.
    const stale = new Error(
      '[BrowserWallet] An error occurred during enable: {"name":"RemoteApiShutdownError","message":"Remote API with channel \'cardano-authenticator\' was shutdown: object can no longer be used."}',
    );
    expect(errorMessage(stale)).toBe(
      "The wallet extension restarted while this page was open. Reload the page, then connect again.",
    );
    expect(errorMessage({ name: "RemoteApiShutdownError", message: "gone" })).toMatch(/Reload the page/);
  });

  it("still reports a declined signature and a plain message", () => {
    expect(errorMessage({ code: 2 })).toMatch(/declined/);
    expect(errorMessage(new Error("Not enough ada"))).toBe("Not enough ada");
  });
});
