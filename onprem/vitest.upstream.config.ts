// 以地端的 D1 相容層執行上游 apps/worker 的完整測試。
// 上游測試檔不需修改：只把它們引用的 helpers/d1（Miniflare）換成本機 SQLite 實作。
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const workerRoot = fileURLToPath(new URL("../apps/worker", import.meta.url));

export default defineConfig({
  root: workerRoot,
  resolve: {
    alias: [
      {
        find: /^(?:\.\.?\/)+helpers\/d1$/,
        replacement: fileURLToPath(
          new URL("./tests/helpers/upstream-d1.ts", import.meta.url),
        ),
      },
    ],
  },
  test: {
    // 與正式執行相同：行程時區固定為 UTC（見 src/platform/timezone.ts）。
    env: { TZ: "UTC" },
    include: ["tests/**/*.test.ts"],
  },
});
