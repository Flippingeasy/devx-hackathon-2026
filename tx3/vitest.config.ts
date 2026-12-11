import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // One line per test: each names the template it ran and what it showed.
    reporters: ["verbose"],
    // trix's devnet binds fixed ports (TRP 8164, minibf 3164), so two suites
    // cannot each boot one at the same time.
    fileParallelism: false,
    // The devnet makes a block every five seconds, and the campaign under
    // test lives for a few minutes.
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
