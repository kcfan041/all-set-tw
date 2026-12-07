# 地端架構

上游基準：v1.9.1（`54cc6bc7`）。決策理由見 [ADR 0001](adr/0001-node-host-with-platform-adapters.md)。

## 一句話

一個 Node.js 程序，以本機實作提供每一個 Cloudflare binding，然後執行**未修改的**上游 Worker。

## 元件

```text
                              瀏覽器 / AI 助理（MCP）
                                       │  HTTP（預設只綁 127.0.0.1:8787）
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ 容器 all-set-tw-onprem（非 root、唯讀根檔案系統、cap_drop ALL）                │
│                                                                               │
│  ┌─ 主機層 onprem/src/http/host.ts ──────────────────────────────────────┐   │
│  │ Host 檢查 → 登入／首次設定頁 → session 或 Bearer token 驗證 → CSRF    │   │
│  │ → 附上短效內部憑證 → 安全標頭                                         │   │
│  └───────────────────────────────┬───────────────────────────────────────┘   │
│                                  │ worker.fetch(request, env, ctx)            │
│  ┌─ 上游 Worker apps/worker/src（原封不動）───────────────────────────────┐  │
│  │ Hono /api、/mcp、靜態資源；scheduled()；queue()                        │  │
│  │ features/*（業務邏輯）  sources/*（22 個連接器）                       │  │
│  └──┬─────────┬──────────┬───────────┬──────────┬──────────┬─────────────┘  │
│     │ DB      │SYNC_QUEUE│ BROWSER   │ AI       │ *_EGRESS │ ASSETS          │
│  ┌──▼───┐ ┌───▼────┐ ┌───▼──────┐ ┌──▼─────┐ ┌──▼──────┐ ┌─▼──────┐          │
│  │D1 相容│ │持久化  │ │本機      │ │可替換  │ │本機     │ │靜態檔  │          │
│  │層     │ │Queue   │ │Chromium  │ │AI      │ │Durable  │ │伺服器  │          │
│  │       │ │        │ │(sandbox) │ │provider│ │Object   │ │        │          │
│  └──┬───┘ └───┬────┘ └──────────┘ └──┬─────┘ └──┬──────┘ └────────┘          │
│     │         │   ▲ 本機排程器（每 10 分鐘 → scheduled()）                    │
│  ┌──▼─────────▼───┴──────────────────────────────▼───┐   ┌───────────────┐   │
│  │ volume allset-data  (/data)                        │   │ volume        │   │
│  │   app.sqlite       金融資料（schema 與 D1 相同）   │   │ allset-secrets│   │
│  │   platform.sqlite  Queue、帳號、token、DO 儲存     │   │ (/secrets)    │   │
│  │   backups/         每日與手動備份                  │   │  加密金鑰     │   │
│  └────────────────────────────────────────────────────┘   │  VAPID 金鑰   │   │
│                                                            └───────────────┘   │
└───────────────────────────────────────────────────────────────────────────────┘
        │ 對外連線（全部由這台主機的 IP 發出）
        ▼
   銀行、電子發票、集保、交易所、匯率來源；使用者選用的 AI API
```

## 請求流程

### 網頁與 API

1. `onprem/src/main.ts` 以 `@hono/node-server` 接收 HTTP，轉成 Web 標準的 `Request`。
2. `onprem/src/http/host.ts` 依序處理：
   - Host 標頭不在允許清單 → 421（防 DNS rebinding）。
   - `/onprem/*` → 登入、首次設定、帳號與權杖管理頁（純 HTML，無 JavaScript）。
   - 沒有有效的 session cookie 或 Bearer token → 導向登入頁或回 401。
   - 以 cookie 驗證的寫入請求，`Origin` 必須與 `Host` 相同 → 否則 403。
   - 移除用戶端送來的 `Cf-Access-Jwt-Assertion`，換成主機簽發的短效內部憑證。
3. 上游 `app.fetch()`。`/api` 與 `/mcp` 上的 `accessMiddleware` 呼叫 `env.ONPREM_AUTH.verify()`
   再驗一次內部憑證與 token 權限（縱深防禦，也涵蓋 MCP 在 Worker 內部轉呼叫 `/api` 的路徑）。
4. 回應補上 `X-Content-Type-Options`、`X-Frame-Options`、`Cache-Control: no-store` 等標頭。

### 排程同步

```text
本機排程器（對齊 :00 :10 :20 …）
  └─ worker.scheduled()
       ├─ recoverStalledSyncRuns()      復原被中斷的同步
       └─ SYNC_QUEUE.send(run-next-scheduled-sync)   寫入 platform.sqlite
持久化 Queue consumer（一次一則）
  └─ worker.queue() → runSchedulerTick() → 一家銀行的同步 → 寫入 app.sqlite
       └─ 還有到期工作 → 再送一則（延遲 20 秒）
```

行為與 Cloudflare 上相同：`max_batch_size = 1`、`max_concurrency = 1`，一次只登入一家銀行。

### 手動同步

`POST /api/connectors/:id/sync` → 建立 manual run、送 `run-manual-sync` 訊息 → Queue consumer
執行 → 前端輪詢狀態。需要 OTP 或驗證碼的互動流程沿用上游的 challenge 機制。

## 各 Adapter 的語意

### D1 相容層（`onprem/src/d1/`）

- 引擎：better-sqlite3（SQLite，與 D1 相同）。WAL、`synchronous = FULL`、外鍵永遠啟用。
- `batch()` 以 `BEGIN IMMEDIATE … COMMIT` 包成單一交易，任何一句失敗就整批 rollback。
  上游的同步鎖 guard（`features/sync/execution.ts`）把鎖檢查與資料寫入放在同一個 batch，依賴這個保證。
- 結果格式、`meta.changes`、`last_row_id`、`first(column)`、`raw()`、`?NNN` 參數、
  綁定值型別規則（`undefined` 與物件拒絕、boolean → 0/1）、錯誤訊息格式都比照 D1。
- 並行：better-sqlite3 是同步 API，每個陳述式與每個 batch 都在同一個 event loop tick 內完成，
  不會與其他請求交錯。CLI 與伺服器是不同程序，靠 WAL 與 `busy_timeout` 協調。
- 驗證方式：上游的 1166 個測試原封不動跑在這一層上（`npm run test:upstream-d1`）。

### Migration（`onprem/src/d1/migrations.ts`）

- 直接使用上游的 `apps/worker/migrations/*.sql`，紀錄表與 wrangler 相同（`d1_migrations`）。
- 每個檔案一個交易；失敗即 rollback 並中止啟動，資料庫停在上一個成功版本。
- 有既有資料且有待套用的 migration 時，先以 `VACUUM INTO` 留下 `pre-migration-*.sqlite` 快照。

### 持久化 Queue（`onprem/src/queue/`）

| 項目     | 行為                                                                              |
| -------- | --------------------------------------------------------------------------------- |
| 儲存     | `platform.sqlite` 的 `queue_messages`                                             |
| 傳遞語意 | at-least-once（與 Cloudflare Queues 相同）                                        |
| 並行     | 一次一則                                                                          |
| ack      | handler 正常結束，或明確 `message.ack()`                                          |
| 重試     | `message.retry({ delaySeconds })`，或 handler 丟出例外（指數退避，上限 5 分鐘）   |
| 重試上限 | 第一次 + 3 次重試後進 `queue_dead_letters`（上游自己在第 3 次就 ack，通常用不到） |
| 當機復原 | 處理中的訊息保留；下次啟動釋放租約並重新投遞，`attempts` 已 +1                    |
| 關機     | 等待處理中的訊息（預設 25 秒），逾時則釋放回 Queue                                |
| 逾時保護 | 單則訊息超過 30 分鐘視為失敗，避免整個 Queue 卡死                                 |

重複投遞的安全性由上游負責（同步鎖、durable run、`recoverStalledSyncRuns`），這部分沒有修改。

### 排程器（`onprem/src/platform/scheduler.ts`）

- 對齊牆上時鐘，預設每 10 分鐘（與上游的 `*/10 * * * *` 相同）。
- 上一輪還沒結束就不重疊執行；每次執行寫入 `scheduler_runs`（保留最近 500 筆）。
- 啟動 15 秒後先跑一次，重啟後立刻復原中斷的工作。停機期間錯過的 tick 不補跑——
  上游的排程以 `sync_jobs.next_run_at` 判斷，一次 tick 就會處理所有到期工作。
- 另外三個內部工作：每日備份、過期 session 清除、心跳。

### 本機瀏覽器（`onprem/src/browser/`）

- 實作 Browser Rendering binding 的協定：`POST/DELETE /v1/devtools/browser`、WebSocket 連線、
  `/v1/sessions`、`/v1/limits`、`/v1/history`。`@cloudflare/puppeteer` 不需要修改。
- 每個 session 一個獨立的 Chromium 程序與暫存設定檔（在 tmpfs，容器停止即消失）。
- `keep_alive` 語意相同：沒有任何 CDP 指令的閒置上限。中斷連線後可用 `sessionId` 重新接回
  （OTP 等待流程依賴這一點）。
- 差異：沒有每日額度與啟動頻率限制，只有同時 session 數上限（預設 2）。超過時回 429，
  上游會轉成可重試的 `BROWSER_BUSY`。
- Chromium 以 sandbox 模式執行，見 [SECURITY.md](SECURITY.md)。

### AI provider（`onprem/src/ai/`）

| 上游呼叫                                   | 地端處理                                                           |
| ------------------------------------------ | ------------------------------------------------------------------ |
| 驗證碼辨識（chat completions 格式 + 圖片） | 原樣轉給 OpenAI-compatible 端點，只換模型名稱                      |
| 交易分類（Clef 格式）                      | 轉成 chat completions 的 JSON 輸出，再轉回 Clef 的 `probabilities` |

- `AI_PROVIDER=disabled`（預設）：不發出任何請求。
- 交易分類另外受 `AI_ALLOW_FINANCIAL_DATA` 管制（預設 false）。不允許時回報上游的
  「額度用完」錯誤碼，上游會暫停掃描，而不是把交易永久標成無法分類。

### Durable Objects（`onprem/src/platform/durable-objects.ts`）

三個上游物件在 Cloudflare 上的用途都是「固定出口機房」或「保存小型快取」：

| 物件                  | Cloudflare 上的目的                          | 地端                                             |
| --------------------- | -------------------------------------------- | ------------------------------------------------ |
| `MegabankEgress`      | 固定兆豐看到的來源 IP，避免異地簡訊          | 出口永遠是這台主機，天然固定                     |
| `FubonEgress`         | 以 Worker `fetch` 代發瀏覽器請求並快取靜態檔 | 同樣的代發邏輯，改用 Node `fetch`；快取存 SQLite |
| `CryptoBrowserEgress` | 交易所拒絕 Workers 出口，改由瀏覽器代發      | 同樣經本機瀏覽器代發                             |

上游的目的地允許清單（只能連兆豐／富邦／交易所的網域）原封不動地生效。

## 資料

| 檔案                             | 內容                                                 | 與上游的關係                               |
| -------------------------------- | ---------------------------------------------------- | ------------------------------------------ |
| `/data/app.sqlite`               | 帳戶、交易、發票、投資、加密後的連線設定             | schema 完全相同，可與 D1 互相匯入匯出      |
| `/data/platform.sqlite`          | Queue、排程紀錄、管理員、session、API token、DO 儲存 | 地端專屬                                   |
| `/data/backups/`                 | 每日自動備份、手動備份、migration 前快照             | 地端專屬                                   |
| `/secrets/config-encryption-key` | 連線設定的 AES-GCM 金鑰來源                          | 等同 Cloudflare 的 `CONFIG_ENCRYPTION_KEY` |
| `/secrets/vapid.json`            | Web Push 金鑰                                        | 等同 `VAPID_*` secrets                     |

兩個 SQLite 檔分開的原因：`app.sqlite` 保持與上游 schema 一致，上游 migration 不會碰到地端的表，
從 Cloudflare 匯入資料時也不會混入平台狀態。

## 程式碼配置

```text
onprem/
├── src/
│   ├── main.ts              伺服器進入點、訊號處理
│   ├── cli.ts               allset 管理指令
│   ├── runtime.ts           Composition Root：組出 Env，接上三個 Worker 入口
│   ├── config.ts            環境變數
│   ├── secrets.ts           加密金鑰與 VAPID
│   ├── backup.ts            備份、驗證、還原
│   ├── setup-token.ts       首次設定權杖
│   ├── d1/                  D1 相容層與 migration
│   ├── queue/               持久化 Queue
│   ├── browser/             本機 Browser Rendering
│   ├── ai/                  AI provider
│   ├── auth/                帳號、session、token、內部憑證、頁面
│   ├── http/                主機層請求管線
│   ├── platform/            排程器、Durable Object、靜態檔、平台資料庫
│   ├── logging/             日誌遮蔽
│   └── shims/               cloudflare:workers
├── tests/                   地端測試（含以上游測試驗證 D1 的 helper）
├── docker/                  seccomp 設定與產生腳本
└── docs/                    本目錄
Dockerfile、compose.yaml、compose.dev.yaml、compose.override.example.yaml、.env.example、.dockerignore
```

## 與 Cloudflare 部署的關係

- Cloudflare 部署路徑（`wrangler*.toml`、`scripts/`、CI、根目錄 `package.json` 與 lockfile）沒有修改。
- `onprem/` 不在根目錄的 npm workspaces 內，`npm ci`、`npm run build`、Workers Builds 都不會碰到它。
- 根目錄的 `npm run format:check` 與 `npm run lint` 會涵蓋 `onprem/`，兩者皆通過。
