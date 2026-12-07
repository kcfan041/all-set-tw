# Cloudflare 依賴清單與移除報告

調查對象：上游 v1.9.1（`54cc6bc7`）。調查方式：閱讀 `wrangler.app.toml`、`apps/worker/src/platform/env.ts`，
並對 `apps/worker/src`、`apps/web/src`、`shared/` 搜尋 Cloudflare 專屬的 import、binding 與 runtime API。

## 結論

- 核心功能對 Cloudflare **雲端服務**的依賴共 9 項，地端全部有替代實作。
- 啟動與執行**不需要** Cloudflare 帳號、API Token、wrangler 登入或任何 Cloudflare 託管服務。
  已驗證：容器在沒有任何 Cloudflare 相關環境變數的情況下啟動並通過健康檢查。
- 仍然使用的 Cloudflare **開源程式碼**：`@cloudflare/puppeteer`（Apache-2.0 的 Puppeteer fork，
  在本機執行，不連線到 Cloudflare）。
- 選用且預設關閉：`AI_PROVIDER=cloudflare`（經 REST API 使用 Workers AI，需要 Cloudflare 帳號）。

## Binding 與服務

| #   | 依賴                                                                          | 使用位置                                                                                           | 用途                                 | 核心功能               | 地端替代                                             | 上游修改                        | 相關測試                                      |
| --- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------ | ---------------------- | ---------------------------------------------------- | ------------------------------- | --------------------------------------------- |
| 1   | Workers runtime（`ExportedHandler`：fetch／scheduled／queue）                 | `apps/worker/src/index.ts`                                                                         | 執行環境                             | 是                     | Node.js 24 + `@hono/node-server`                     | 無                              | `pipeline.test.ts`、`host.test.ts`            |
| 2   | D1（`DB`）                                                                    | `db/`、所有 `repository.ts`（透過 `drizzle-orm/d1` 與 raw SQL）                                    | 全部資料                             | 是                     | better-sqlite3 + D1 相容層                           | 無                              | `d1.test.ts`、上游 1166 個測試                |
| 3   | D1 migrations（wrangler）                                                     | `apps/worker/migrations/*.sql`（80 個）                                                            | Schema 管理                          | 是                     | 本機 migration runner，沿用 `d1_migrations` 表       | 無                              | `d1.test.ts`                                  |
| 4   | Queues（`SYNC_QUEUE`）                                                        | `features/sync/scheduling/queue.ts`、`recovery.ts`、`scheduler.ts`、`classification/ai-service.ts` | 背景同步、分段同步、AI 分類          | 是                     | SQLite 持久化 Queue                                  | 無                              | `queue-scheduler.test.ts`、`pipeline.test.ts` |
| 5   | Cron Triggers（`*/10 * * * *`）                                               | `index.ts` 的 `scheduled()`                                                                        | 排程同步、復原中斷的工作             | 是                     | 本機排程器                                           | 無                              | `queue-scheduler.test.ts`、`pipeline.test.ts` |
| 6   | Browser Rendering（`BROWSER`）                                                | `sources/browser.ts` 與 12 個銀行／券商連接器；另有 2 個交易所經瀏覽器代發                         | 需要瀏覽器登入的銀行、交易所代發     | 是                     | 本機 Chromium，實作同一套 binding 協定               | 無                              | `browser.test.ts`                             |
| 7   | Workers AI（`AI`）                                                            | `features/ocr/service.ts`（12 個連接器的驗證碼）、`classification/ai-service.ts`                   | 驗證碼辨識、交易分類                 | 否（可手動輸入驗證碼） | 可替換 provider，預設停用                            | 無                              | `ai.test.ts`                                  |
| 8   | Durable Objects（`MEGABANK_EGRESS`、`FUBON_EGRESS`、`CRYPTO_BROWSER_EGRESS`） | `platform/*-egress*.ts`、`sources/{megabank,fubon,binance,max}/sync.ts`                            | 固定出口機房、靜態檔快取、交易所代發 | 是（對應的 4 個來源）  | 單一程序內的具名實例 + SQLite 儲存                   | 無                              | `platform.test.ts`                            |
| 9   | Workers Static Assets（`ASSETS`）                                             | `index.ts`：`app.get("*", …ASSETS.fetch)`                                                          | 提供前端                             | 是                     | 靜態檔伺服器                                         | 無                              | `platform.test.ts`、`host.test.ts`            |
| 10  | Cloudflare Access（JWT 驗證）                                                 | `middleware/access.ts`、`platform/access-auth.ts`                                                  | 身分驗證                             | 是                     | 主機層的本機帳號、session、API token                 | **14 行**（`ONPREM_AUTH` seam） | `host.test.ts`                                |
| 11  | Access Managed OAuth                                                          | `docs/006-mcp.md`（設定在 Cloudflare 端）                                                          | MCP 用戶端登入                       | 否                     | 內建 OAuth 2.1 授權伺服器（另保留 Bearer token）     | 無                              | `oauth.test.ts`                               |
| 12  | Worker Secrets                                                                | `CONFIG_ENCRYPTION_KEY`、`VAPID_*`                                                                 | 加密金鑰、推播金鑰                   | 是                     | secrets volume／Docker secrets／環境變數             | 無                              | `platform.test.ts`                            |
| 13  | Workers Builds、Deploy to Cloudflare、`scripts/deploy-with-vapid.mjs`         | `scripts/`、`package.json` 的 `cloudflare` 區塊                                                    | 部署、金鑰初始化、D1 migration       | 否（部署工具）         | Dockerfile、compose、啟動時自動 migration 與金鑰產生 | 無                              | Docker 驗證情境                               |
| 14  | Observability（logs／traces）                                                 | `wrangler.app.toml`                                                                                | 日誌                                 | 否                     | 容器 stdout（JSON 行）+ 遮蔽                         | 無                              | `platform.test.ts`                            |

「相容性風險」與各項的細節：

- **#1 Runtime**：上游使用的都是 Web 標準 API。差異在 `fetch` 的底層實作（workerd vs. undici），
  可能影響以 TLS 指紋辨識用戶端的銀行。只能以真實帳戶驗證。
- **#2 D1**：同為 SQLite。已比照的行為見 [ARCHITECTURE.md](ARCHITECTURE.md)。途中發現並修正一項差異：
  `?NNN` 編號參數在 better-sqlite3 需要以具名方式綁定。
- **#4 Queues**：Cloudflare 的訊息保留期限、dead letter queue 設定在地端以固定值實作。
- **#6 Browser**：Chromium 版本來自 Debian bookworm 的套件，與 Cloudflare 的版本不同。
  瀏覽器的來源 IP 從 Cloudflare 機房變成使用者的網路。
- **#7 AI**：上游的分類模型（`@cf/cloudflare/clef-flash`）會輸出校準過的機率；一般的對話模型
  輸出的機率比較粗略，門檻（0.35／0.9）沿用上游的值。屬於「部分相容」。
- **#10 Access**：見 [SECURITY.md](SECURITY.md)。

## Runtime API 與 import

| 項目                                                                                 | 位置                                                   | 地端處理                                                             |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------ | -------------------------------------------------------------------- |
| `import { DurableObject } from "cloudflare:workers"`                                 | `platform/*-egress-object.ts`（3 個檔案）              | 打包時 alias 到 `onprem/src/shims/cloudflare-workers.ts`             |
| `@cloudflare/puppeteer`                                                              | `sources/browser.ts` 與 16 個連接器檔案                | 不替換；在本機執行，對接本機的 `BROWSER` binding                     |
| `ctx.waitUntil()`                                                                    | `index.ts` 的 `scheduled()`、MCP 的 `executionCtx`     | `runtime.ts` 追蹤這些 promise，關機時等待                            |
| `nodejs_compat`：`node:async_hooks`（`AsyncLocalStorage`）、`web-push`、`node-forge` | `sources/sync-progress.ts`、`features/notifications/`  | Node.js 原生支援                                                     |
| Web Crypto（AES-GCM、RSA 驗章、SHA-256）                                             | `platform/crypto.ts`、`access-auth.ts`、各連接器       | Node.js 內建 `crypto.subtle`                                         |
| `response.webSocket`（workerd 專屬）                                                 | `@cloudflare/puppeteer` 的 `WorkersWebSocketTransport` | 本機 binding 回傳帶有 `webSocket` 屬性的物件，橋接到 Chromium 的 CDP |
| `namespace.getByName(name, { locationHint })`                                        | `platform/*-egress.ts`                                 | 支援 `getByName`；`locationHint` 在單機沒有意義，忽略                |
| `ctx.storage.get／put／delete／list／setAlarm`                                       | `FubonEgress`、`CryptoBrowserEgress`                   | SQLite 儲存；alarm 以計時器實作                                      |

搜尋後確認**沒有使用**：KV、R2、Cache API、`HTMLRewriter`、`connect()` TCP socket、Hyperdrive、
Vectorize、Analytics Engine、Service Bindings、Email Workers、Rate Limiting binding。

## 前端的 Cloudflare 相關內容

前端沒有執行期的 Cloudflare 依賴，但有幾處**文字與連結**是針對 Cloudflare 部署寫的。
地端沒有修改前端（維持與上游一致），所以這些內容仍會顯示：

| 位置                                         | 內容                                                               | 地端的實際情況                                                          |
| -------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `features/settings/model/mcp.ts`             | MCP 設定教學：Cloudflare Access Managed OAuth、ChatGPT OAuth 步驟  | 不適用。地端的連線方式見 [DEPLOYMENT.md](DEPLOYMENT.md)「連接 AI 助理」 |
| `features/settings/model/release-update.ts`  | 「到 Cloudflare 重新部署以更新」的連結                             | 只在 `updateMethod` 為 cloudflare 時顯示；地端建置時為 `null`，不顯示   |
| MCP 工具說明（`features/mcp/route.ts`）      | 提到「Cloudflare Browser 每日額度」「透過 Cloudflare Access 登入」 | 地端沒有每日額度；`whoami` 回傳地端帳號                                 |
| 瀏覽器忙碌的錯誤訊息（`sources/browser.ts`） | 「Cloudflare 瀏覽器暫時達到使用上限」                              | 代表本機同時 session 數已滿                                             |

這些是可以貢獻回上游的改進（依部署平台顯示不同說明），目前列為已知限制。

## 部署與建置期的外部依賴

| 項目                                                | 何時       | 說明                                             |
| --------------------------------------------------- | ---------- | ------------------------------------------------ |
| npm registry                                        | 建置映像檔 | 版本由兩份 lockfile 固定（根目錄與 `onprem/`）   |
| Docker Hub（`node:24-bookworm-slim`）               | 建置映像檔 | 以 digest 固定                                   |
| Debian 套件庫（chromium、fonts-wqy-microhei、tini） | 建置映像檔 | 版本隨建置時間而定；重建即取得 Chromium 安全更新 |
| GitHub                                              | 無         | 建置不需要 `.git`，也不抓取上游                  |
