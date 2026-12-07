# ADR 0001：以 Node.js 主機搭配平台 Adapter 執行未修改的上游 Worker

- 狀態：已採用
- 日期：2026-12-07
- 上游基準：`TedLin1993/all-set-tw` v1.9.1（`54cc6bc7`）

## 背景

ALL SET 是為 Cloudflare Workers 設計的。要讓它在地端以 `docker compose up -d` 執行，必須決定
「誰來提供 Workers runtime 與各個 binding」。原始碼調查的重點如下（完整清單見
[DEPENDENCY_INVENTORY.md](../DEPENDENCY_INVENTORY.md)）：

- 業務邏輯是 Hono 應用程式，所有平台能力都經由 `Env` 的 binding 取得
  （`apps/worker/src/platform/env.ts`）：`DB`、`SYNC_QUEUE`、`ASSETS`、`BROWSER`、`AI`，以及三個
  Durable Object。程式碼裡**沒有**直接呼叫 Cloudflare REST API，也沒有使用 KV、R2、Cache API、
  `HTMLRewriter` 或 `connect()` socket。
- 唯一的 Cloudflare 專屬 import 是 `cloudflare:workers`（三個 Durable Object 基底類別）與
  `@cloudflare/puppeteer`（17 個檔案）。
- 上游的 1166 個後端測試全部在 Node.js（vitest）下執行，連接器的 protocol／client 層依文件規定
  「不依賴 Hono、D1、Worker `Env`」。也就是說，業務邏輯在 Node.js 上執行這件事，上游每天都在驗證。
- 上游自己的本機開發流程（`scripts/dev-worker.mjs`）為了中國信託另外啟動一個 **Node.js relay**，
  原因寫在 `apps/worker/src/sources/ctbc/connector.ts`：
  「Local workerd cannot negotiate CTBC's TLS endpoint even though production Workers can.」
  本機的 workerd 連不上中國信託，Node.js 的 `fetch` 可以。

## 評估的方案

### 方案 A：Cloudflare Runtime 本機化（workerd／Miniflare／`wrangler dev`）

以開源的 workerd 執行原始 Worker，binding 由 Miniflare 模擬。

| 項目              | 評估                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------ |
| 原始碼修改量      | 最少（理論上為零）                                                                               |
| D1                | Miniflare 以 Durable Object + SQLite 模擬，可持久化                                              |
| Queues            | Miniflare 的 Queue **只存在記憶體**，程序結束即遺失 → 不符合「不得使用單純的記憶體 Queue」       |
| Cron              | 本機不會自動觸發，需另外呼叫 `/cdn-cgi/handler/scheduled`                                        |
| Browser Rendering | 僅 `wrangler dev` 的開發用模擬，執行時下載 Chrome；不是為長期執行設計                            |
| Workers AI        | 沒有本機實作（上游的本機設定是 `remote = true`，需要 Cloudflare 帳號）                           |
| Cloudflare Access | 沒有本機實作，仍須自行處理身分驗證                                                               |
| 銀行連線          | **本機 workerd 無法與中國信託完成 TLS**（上游已記錄），仍需要一個 Node.js relay                  |
| 正式環境適用性    | Miniflare 與 `wrangler dev` 是開發工具；上游文件與 Cloudflare 文件都未將其定位為正式環境 runtime |

這個方案的評估來自原始碼、上游的本機開發設定與 Miniflare／wrangler 的設定項目，沒有另外建立可執行的 PoC：
上面任何一項（記憶體 Queue、缺少 AI 與 Access、中信 TLS）單獨就足以排除它，再花時間把 workerd 跑起來不會改變結論。

結論：Queue、AI、Access、Browser 四項不論如何都要自己實作，而且還得為 workerd 的 TLS 行為再加一個
Node.js 程序。保留 workerd 換到的只有「不改 import」，卻多了一層不適合正式環境的模擬器。**不採用。**

### 方案 B：Platform Adapter

把平台差異抽象成介面，分別實作 Cloudflare 與 Local。

上游其實已經做了一半：`Env` 的 binding 就是這個介面。再往上疊一層自訂的抽象（例如把所有
`env.DB.prepare()` 改成自家的 `Database` 介面）需要修改上游數百個檔案，每次同步上游都會衝突，
而換到的東西 binding 介面本身已經提供了。

結論：**採用它的精神，但把 Cloudflare 的 binding 型別本身當作介面**，不另外發明一層。

### 方案 C：原生 Runtime 移植（Node.js）

以 Node.js 取代 Workers runtime。

上游使用的 Web 標準 API（`fetch`、`Request`／`Response`、Web Crypto、`AbortSignal`、`AsyncLocalStorage`、
`WebSocket`）在 Node.js 22+ 都是內建的，Hono 也官方支援 Node.js。需要補的只有 binding。

## 決定

**採用 B + C 的混合方案：一個 Node.js 主機程式（`onprem/`），以本機實作提供每一個 Cloudflare
binding，然後直接 import 並執行未修改的上游 Worker。**

```text
onprem/src/runtime.ts
  import worker from "../../apps/worker/src/index"   ← 上游 Worker，原封不動
  worker.fetch(request, env, ctx)      ← HTTP 伺服器
  worker.scheduled(controller, env, ctx) ← 本機排程器
  worker.queue(batch, env, ctx)        ← 持久化 Queue 的 consumer
```

| Binding           | 地端實作                                                | 位置                                     |
| ----------------- | ------------------------------------------------------- | ---------------------------------------- |
| `DB`（D1）        | better-sqlite3，實作 D1 的 prepare／batch／exec 語意    | `onprem/src/d1/`                         |
| `SYNC_QUEUE`      | SQLite 持久化 Queue，at-least-once                      | `onprem/src/queue/`                      |
| Cron Trigger      | 對齊牆上時鐘的本機排程器                                | `onprem/src/platform/scheduler.ts`       |
| `BROWSER`         | 以 Browser Rendering 的 REST／CDP 協定包裝本機 Chromium | `onprem/src/browser/`                    |
| `AI`              | 可替換 provider（停用／OpenAI-compatible／Workers AI）  | `onprem/src/ai/`                         |
| Durable Objects   | 單一程序內的具名實例 + SQLite 儲存                      | `onprem/src/platform/durable-objects.ts` |
| `ASSETS`          | 靜態檔伺服器                                            | `onprem/src/platform/assets.ts`          |
| Cloudflare Access | 主機層的帳號、session、API token                        | `onprem/src/auth/`、`onprem/src/http/`   |

兩個關鍵的設計選擇讓上游修改量降到最低：

1. **`@cloudflare/puppeteer` 不替換。** 它只透過 binding 的 `fetch()` 溝通（幾個 REST 端點加一條
   WebSocket）。地端實作的是「binding 那一側」的協定，SDK 與 17 個連接器檔案完全不動。
   若改成 alias 到 `puppeteer-core`，兩個函式庫的 API 差異會變成長期的維護負擔。
2. **`cloudflare:workers` 以打包工具的 alias 換成 10 行的 shim**（`onprem/src/shims/`），不改上游 import。

## 對上游的修改

只有一處，新增 14 行、刪除 2 行（`git diff 54cc6bc..on-premises -- apps/`）：

- `apps/worker/src/platform/env.ts`：`Env` 新增選用的 `ONPREM_AUTH` 驗證器。
- `apps/worker/src/middleware/access.ts`：有 `ONPREM_AUTH` 時用它驗證身分，否則照舊驗證
  Cloudflare Access JWT。

Cloudflare 部署不會設定這個 binding，行為不變。根目錄的 `package.json`、`package-lock.json`、
`wrangler*.toml`、CI 與部署腳本都沒有修改；`onprem/` 是獨立的 npm 專案，有自己的 lockfile。

## 各方案比較

| 面向            | A：workerd             | B：全面抽象    | **B+C：Node 主機 + binding 實作**             |
| --------------- | ---------------------- | -------------- | --------------------------------------------- |
| 上游修改量      | 0 行                   | 數百個檔案     | **14 行**                                     |
| 功能完整性      | Queue／AI／Access 仍缺 | 完整           | 完整                                          |
| 正式環境可靠性  | 低（開發用模擬器）     | 高             | 高                                            |
| 銀行 TLS 相容性 | 中信需額外 relay       | 與 Node 相同   | Node `fetch`（上游測試與 relay 使用的同一個） |
| 閒置資源        | workerd + Node relay   | 單一程序       | 單一程序，實測約 60 MiB                       |
| 上游同步成本    | 低                     | 高（處處衝突） | 低（新增檔案為主）                            |
| 測試可行性      | 需啟動 workerd         | 佳             | 佳；上游 1166 個測試可直接跑在地端 D1 上      |

## 後果

正面：

- 上游更新幾乎不會與地端程式碼衝突（地端程式碼集中在 `onprem/` 與根目錄幾個新檔案）。
- 上游的測試可以原封不動地用來驗證地端的 D1 相容層（`npm run test:upstream-d1`）。
- 單一容器、單一程序、兩個 SQLite 檔。

需要注意：

- Node.js 與 workerd 的 `fetch` 實作不同（undici vs. workerd）。銀行若以 TLS 指紋或標頭順序辨識
  用戶端，行為可能與 Cloudflare 上不同。這只能以真實帳戶驗證，列在
  [COMPATIBILITY_MATRIX.md](../COMPATIBILITY_MATRIX.md) 的人工驗收清單。
- 上游若新增 binding 或使用新的 Workers 專屬 API，地端必須補上對應實作。
  檢查方式見 [UPSTREAM_SYNC.md](../UPSTREAM_SYNC.md)。
- 本機瀏覽器實作的是 Browser Rendering 協定中上游用到的部分；SDK 升級後需重跑
  `onprem/tests/browser.test.ts`。
