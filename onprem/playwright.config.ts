// 前端 e2e：真實瀏覽器 → 真正啟動的地端伺服器（正式的前端 build、主機層的登入與安全標頭）。
//
//   onprem    地端專屬流程，不模擬任何 API：登入、真實的 /api、資料寫入後在畫面上看得到、登出。
//   upstream  上游既有的 e2e（apps/web/e2e）原封不動，改對地端提供的前端執行。
//             上游的測試自己模擬 /api，所以這一組驗證的是「地端提供的前端 bundle、
//             CSP 與登入狀態不會讓上游的主要操作流程壞掉」，不是後端。
import { defineConfig, devices } from "@playwright/test";
import { E2E_ORIGIN, E2E_PORT, STORAGE_STATE } from "./e2e/account";

const chrome = {
  ...devices["Desktop Chrome"],
  // 指定系統上的瀏覽器（例如 CI 的 Google Chrome）；未指定時使用 Playwright 自己下載的 Chromium。
  ...(process.env.ALLSET_E2E_BROWSER_CHANNEL
    ? { channel: process.env.ALLSET_E2E_BROWSER_CHANNEL }
    : {}),
};

export default defineConfig({
  outputDir: "e2e/.results",
  reporter: "line",
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  use: { baseURL: E2E_ORIGIN, trace: "retain-on-failure" },
  projects: [
    {
      name: "login",
      testDir: "./e2e",
      testMatch: "login.setup.ts",
      use: chrome,
    },
    {
      name: "onprem",
      testDir: "./e2e",
      testMatch: "*.spec.ts",
      dependencies: ["login"],
      // 這一組會登出與改動資料，依序執行。
      fullyParallel: false,
      use: chrome,
    },
    {
      name: "upstream",
      testDir: "../apps/web/e2e",
      dependencies: ["login"],
      fullyParallel: true,
      use: {
        ...chrome,
        storageState: STORAGE_STATE,
        // 上游以 page.route 模擬 /api；service worker 發出的請求不會經過它。
        serviceWorkers: "block",
      },
    },
  ],
  webServer: {
    command: "node e2e/start-server.mjs",
    url: `http://127.0.0.1:${E2E_PORT}/onprem/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "ignore",
    stderr: "pipe",
  },
});
