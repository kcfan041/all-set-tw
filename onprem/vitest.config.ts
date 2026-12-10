import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": fileURLToPath(
        new URL("./src/shims/cloudflare-workers.ts", import.meta.url),
      ),
    },
  },
  test: {
    // 與正式執行相同：行程時區固定為 UTC（見 src/platform/timezone.ts）。
    env: { TZ: "UTC" },
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
