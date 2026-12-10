# 測試報告

日期：2026-12-07　上游基準：v1.9.1（`54cc6bc76b4fbcb7e620c77826e645e0b0cc46b3`）

這份報告只記錄**實際執行過**的測試。沒有執行的項目明確標示為未執行，並說明原因。

## 測試環境

| 環境                   | 用途                          | 版本                                                                                                      |
| ---------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------- |
| 開發機                 | 開發、快速迭代                | Windows 10、Node.js 24.4.1（另有 20.19.1）、Docker Desktop（Engine 29.8.0，WSL2，x86-64，6 CPU／12.5 GB） |
| Linux 容器（上游檢查） | Baseline 與回歸               | `node:22-bookworm`，Node.js 22.23.5（與上游 CI 的 Node 22 一致），全新 clone                              |
| Linux 容器（地端測試） | 地端測試與上游測試跑在地端 D1 | 映像檔的 build stage：Node.js 24.23.0、Chromium 156.0.8078.129、非 root、套用 `seccomp-chromium.json`     |
| 執行期容器             | 部署驗證                      | `all-set-tw-onprem:local`（`node:24-bookworm-slim`）                                                      |

## 1. Baseline（修改前的上游）

目的：分清楚哪些問題是上游或環境本來就有的，不是移植造成的。

### 與上游 CI 相同的環境（Linux、Node 22、全新 clone）

| 檢查                                             | 結果                           |
| ------------------------------------------------ | ------------------------------ |
| `npm run format:check`                           | 通過                           |
| `npm run lint`                                   | 通過                           |
| `npm run typecheck`                              | 通過                           |
| Worker 測試（`vitest run tests`）                | 101 個檔案通過                 |
| `npm run test:deploy`（部署腳本，`node --test`） | 33 個測試：30 通過、**3 失敗** |
| `npm run test:unit`（前端）                      | 12 個檔案通過                  |
| `npm run build:app`                              | 通過                           |

`test:deploy` 失敗的三個測試（都在 `scripts/sync-upstream.test.mjs`，測的是上游的 fork 同步腳本）：

- 三方合併發生程式碼衝突時不改 working tree 且不 push
- 先前同步後的非衝突使用者修改會保留，且不引入上游 parent
- 獨立部署辨識匯入與同步版本，自行新增 commit 後顯示未知

這三個失敗在**未修改的上游**上就會出現（以 `git clone TedLin1993/all-set-tw` 的 `main` 重現），
推測與容器內的 git 環境有關（root 使用者、全域設定），沒有進一步調查。它們與地端移植無關，地端也沒有修改這些腳本。

### 開發機（Windows）上的環境性差異

| 現象                                                                                  | 原因                                        | 處理                                            |
| ------------------------------------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------- |
| Node 20.19.1：8 個測試檔無法載入（`webidl.util.markAsUncloneable is not a function`） | `jsdom` 30 需要 Node 22 以上                | 改用 Node 24 後 101 個檔案、1166 個測試全數通過 |
| `format:check` 回報 575 個檔案                                                        | Git 的 `core.autocrlf=true` 把換行轉成 CRLF | 在這個 clone 設定 `core.autocrlf=false` 後通過  |
| `test:deploy` 23 個失敗                                                               | 部署腳本的測試假設 POSIX 環境               | 不處理；以 Linux 容器的結果為準                 |

## 2. 移植後：上游的檢查（確認沒有破壞 Cloudflare 路徑）

環境：Linux、Node 22.23.5、全新 clone `on-premises` 分支（`173c3e6`）。

| 檢查                             | Baseline       | 移植後               |
| -------------------------------- | -------------- | -------------------- |
| `format:check`（涵蓋 `onprem/`） | 通過           | 通過                 |
| `lint`（涵蓋 `onprem/`）         | 通過           | 通過                 |
| `typecheck`                      | 通過           | 通過                 |
| Worker 測試                      | 101 個檔案通過 | 101 個檔案通過       |
| `test:deploy`                    | 30／33         | 30／33（同樣的三個） |
| 前端單元測試                     | 12 個檔案通過  | 12 個檔案通過        |
| `build:app`                      | 通過           | 通過                 |

結論：上游的檢查結果在移植前後完全相同。根目錄的 `package.json`、lockfile、`wrangler*.toml`、
CI 與 `scripts/` 沒有修改。

**沒有執行**：實際部署到 Cloudflare（沒有 Cloudflare 帳號）。前端的 Playwright e2e 在 baseline 階段沒有執行，之後已對地端伺服器執行，見「5c」。

## 3. 上游測試跑在地端的 D1 相容層

`npm run test:upstream-d1`：以 vitest alias 把上游測試使用的 `tests/helpers/d1`（Miniflare 的 D1）
換成地端的 SQLite 實作，上游測試檔本身不修改。

| 環境                     | 測試檔 | 測試數 | 結果     |
| ------------------------ | ------ | ------ | -------- |
| Windows、Node 24.4.1     | 101    | 1166   | 全數通過 |
| Linux 容器、Node 24.23.0 | 101    | 1166   | 全數通過 |

這是地端資料庫層最主要的相容性證據，涵蓋上游所有使用資料庫的邏輯：同步寫入（`persistence.test.ts` 72 個測試）、
轉帳與退款配對、信用卡繳款、投資部位、AI 分類的儲存、電子發票的 durable run、解除連結與資料刪除等。

第一次執行時有 118 個測試失敗，原因是 `?NNN` 編號參數的綁定方式不同；修正後全數通過。
這正是這項測試的價值：它找到了閱讀程式碼時沒有注意到的差異。

## 4. 地端測試（`onprem/tests`）

| 測試檔                      | 測試數  | 涵蓋                                                                                                                                                                         |
| --------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `d1.test.ts`                | 10      | 結果格式、`RETURNING`、`?NNN`、型別規則、batch 的交易性、外鍵、migration 套用／重複執行／失敗 rollback／重開後資料仍在                                                       |
| `queue-scheduler.test.ts`   | 11      | 依序處理、延遲、重試與 attempts、dead letter、**程序被終止後重新投遞**、關機釋放、排程對齊、執行紀錄、不重疊、中斷標記                                                       |
| `host.test.ts`              | 19      | 首次設定、登入與鎖定、登出、變更密碼、未登入全部拒絕、偽造內部憑證、CSRF、Host 檢查、安全標頭、token 權限、過期與撤銷、MCP 查詢與寫入限制、憑證不外洩、部署選項              |
| `ai.test.ts`                | 9       | 停用模式、驗證碼請求轉接、財務資料管制、分類結果轉換、錯誤分類、設定                                                                                                         |
| `platform.test.ts`          | 14      | 金鑰產生／相容／遺失時拒絕／明確同意才換新／與資料不符時拒絕啟動、VAPID、備份驗證與還原、竄改偵測、自動備份清除、日誌遮蔽、Durable Object、靜態檔路徑穿越                    |
| `pipeline.test.ts`          | 3       | 端到端：HTTP → Queue → Worker → 資料庫（mock 銀行）；失敗時的狀態與日誌；排程 tick                                                                                           |
| `browser.test.ts`           | 5       | 真實 Chromium：以上游的函式取得 session、操作頁面、Cookie、截圖；中斷後以 sessionId 接回；容量上限；閒置逾時；取消時關閉                                                     |
| `oauth.test.ts`             | 18      | MCP OAuth 2.1：探索、動態註冊、PKCE、唯讀預設與 scope、token 只能用在 /mcp、授權碼與 refresh token 的重複使用偵測、到期、撤銷、機密型用戶端、redirect URI 規則、遠端存取閘門 |
| `two-factor.test.ts`        | 16      | RFC 6238／4648 測試向量、密鑰加密、啟用與確認、登入第二步驟、防重放、備援碼、鎖定、停用、與 OAuth 同意頁的關係、救援                                                         |
| `oauth-sdk-interop.test.ts` | 4       | 官方 MCP SDK 用戶端（`@modelcontextprotocol/client` 2.4.0）：由 SDK 自行探索、註冊、PKCE、呼叫工具；到期後自動 refresh；`insufficient_scope` 權限升級；撤銷後回到重新授權    |
| `hardening.test.ts`         | 11      | 安全審查的修正：`next` 重導向、偽造 Host／代理標頭無法繞過遠端 MCP 閘門、改密碼與啟用雙重驗證後撤銷權杖與授權、建立權杖需重新驗證、瀏覽器行程環境不含機密、驗證碼來源的提示  |
| `timezone.test.ts`          | 3       | 重現上游在 Asia/Taipei 下的日期偏移；啟動後行程固定為 UTC；`ALLSET_TIMEZONE` 的解析                                                                                          |
| 合計                        | **124** |                                                                                                                                                                              |

| 環境                                                                 | 結果                                                                                                 |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Windows、Node 24.4.1、本機 Chrome／Edge                              | 12 個檔案、124 個測試全數通過（安全審查修正的提交；`queue-scheduler.test.ts` 另增 1 項佇列錯誤復原） |
| Linux 容器、Node 24.23.0、Chromium 156（sandbox 啟用、非 root）      | 7 個檔案、71 個測試全數通過（`799fc62`，OAuth 與雙重驗證加入之前）                                   |
| GitHub Actions、Ubuntu 24.04、Node 24、Google Chrome（sandbox 啟用） | 9 個檔案、105 個測試全數通過（`8f696ef`）                                                            |

各列括號內是執行時的 commit。沒有任何測試被略過，包含 `browser.test.ts`。

`browser.test.ts` 使用測試自己啟動的本機 HTTP 伺服器作為「模擬登入頁」，沒有連到任何真實網站。

## 5. Docker 驗證情境

以 `docker compose` 啟動完整服務後逐項操作。除非另外註明，環境為 Docker Desktop for Windows（x86-64）。

| #   | 情境                                       | 結果             | 實際觀察                                                                                                                                                                                                                                      |
| --- | ------------------------------------------ | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 全新環境可以成功建置                       | ✅               | 首次建置 224 秒（含下載基底映像檔與套件）；映像檔 1.05 GB                                                                                                                                                                                     |
| 2   | 全新環境可以成功啟動                       | ✅               | 套用 80 個 migration 後，7 秒內通過健康檢查                                                                                                                                                                                                   |
| 3   | 不提供任何 Cloudflare 憑證也可以啟動       | ✅               | 容器內沒有任何 Cloudflare 相關環境變數；日誌 `"ai":"disabled"`、`encryptionKeySource":"generated"`                                                                                                                                            |
| 4   | 重新啟動容器後資料仍然存在                 | ✅               | `docker compose restart` 後，先前建立的資產與連線設定仍在，登入 session 仍有效                                                                                                                                                                |
| 5   | 更新容器後資料仍然存在                     | ✅               | `up -d --force-recreate` 與 `up -d --build`（換新映像檔）後資料仍在                                                                                                                                                                           |
| 6   | Database migration 可以正常執行            | ✅               | 80 個 migration；失敗 rollback 由 `d1.test.ts` 驗證                                                                                                                                                                                           |
| 7   | 排程系統可以正常觸發                       | ✅               | `allset status` 顯示 `scheduler.lastRun` 與 `completed`；每日備份在整點自動產生（`auto-daily-…`）                                                                                                                                             |
| 8   | 任務失敗後可以正常重試                     | ✅（自動化測試） | `queue-scheduler.test.ts`                                                                                                                                                                                                                     |
| 9   | 程序意外終止後不會遺失重要任務             | ✅               | Queue 中有待處理訊息時以 `docker kill -s KILL` 終止容器（exit 137）；重啟後訊息仍在，到期後被處理，無 dead letter。「處理到一半被終止」的情境由 `queue-scheduler.test.ts` 模擬（重啟後重新投遞，attempts +1）；**沒有**在真實同步途中終止容器 |
| 10  | AI 功能停用時核心功能仍可運作              | ✅               | 預設即停用；所有情境都在這個設定下執行                                                                                                                                                                                                        |
| 11  | MCP 可以在授權後正常查詢                   | ✅               | 以 curl 對執行中的伺服器：`initialize`、`tools/list`（13 個工具）、`whoami`、`get_financial_overview`                                                                                                                                         |
| 12  | 未授權使用者無法存取敏感 API               | ✅               | 未登入 401；設定前 503；錯誤的 Host 421；無 Origin 的寫入 403；偽造憑證 401；唯讀 token 寫入 403                                                                                                                                              |
| 13  | 資料庫備份可以成功還原                     | ✅               | 備份 → 新增資料 → 停止 → `allset restore` → 啟動：資料回到備份時的狀態，帳號仍可登入；執行中還原會被拒絕                                                                                                                                      |
| 14  | 錯誤日誌不會暴露敏感資訊                   | ✅（有限）       | `pipeline.test.ts`：同步失敗時的日誌與狀態不含密碼；`platform.test.ts`：遮蔽規則。容器日誌中未出現測試用的密碼與金鑰。**沒有**檢視過真實銀行同步的日誌                                                                                        |
| 15  | 核心功能不存在未聲明的 Cloudflare 雲端依賴 | ✅               | 原始碼搜尋與依賴清單；服務在無 Cloudflare 設定下運作；閒置時的封包擷取沒有任何對外連線（見 [EXTERNAL_DEPENDENCIES.md](EXTERNAL_DEPENDENCIES.md)）。擷取不涵蓋真實同步期間                                                                     |
| 16  | 模擬銀行同步可以正確寫入交易資料           | ✅（mock）       | `pipeline.test.ts`；另有上游的 mock 同步測試跑在地端 D1 上                                                                                                                                                                                    |
| 17  | 原始 Cloudflare 部署路徑沒有明顯回歸       | ✅（測試層）     | 第 2 節。**沒有**實際部署到 Cloudflare                                                                                                                                                                                                        |

其他實際確認的項目：

| 項目             | 觀察                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 非 root 執行     | 容器內 `id -u` = 1000                                                                                                          |
| 權限最小化       | `/proc/1/status`：`CapEff: 0000000000000000`、`NoNewPrivs: 1`、`Seccomp: 2`                                                    |
| 唯讀根檔案系統   | 寫入 `/app` 回報 `Read-only file system`                                                                                       |
| 金鑰與資料分離   | `/secrets/config-encryption-key`（0600）與 `/data/app.sqlite` 在不同 volume                                                    |
| 只綁定 loopback  | `docker compose ps`：`127.0.0.1:…->8787/tcp`                                                                                   |
| 優雅關機         | `docker compose stop`：日誌 `onprem_stopping` → `onprem_stopped`，exit code 0，1 秒內完成（閒置時）                            |
| Chromium sandbox | 預設 seccomp：`No usable sandbox!`；套用 `seccomp-chromium.json`：`allset browser-check` 成功；啟動日誌 `onprem_browser_ready` |
| 前端可用         | 以真實 Chrome 登入後載入總覽頁，顯示測試資料，12 個 API 請求皆 200，Service Worker 註冊成功                                    |
| 首次設定權杖     | 錯誤的權杖 403；缺少同源 Origin 403；使用後檔案即刪除                                                                          |

### 乾淨 clone 的驗證

從 GitHub 重新 clone `on-premises` 分支到另一個目錄，以 `docker compose build --no-cache` 建置後啟動：

| 項目                              | 結果                                                        |
| --------------------------------- | ----------------------------------------------------------- |
| `docker compose build --no-cache` | 成功，236 秒                                                |
| `docker compose up -d`            | 6 秒內通過健康檢查；80 個 migration；`onprem_browser_ready` |
| 容器內的 Cloudflare 相關環境變數  | 0 個                                                        |
| 未登入的 API 請求                 | 被拒絕（尚未設定時為 503）                                  |
| port 綁定                         | `8787/tcp -> 127.0.0.1:38787`（只有 loopback）              |

這確認了推送到 GitHub 的內容本身就可以建置與啟動，不依賴開發目錄裡未提交的檔案。

### 從 Cloudflare 搬遷的流程（合成資料）

以另一個環境的 `app.sqlite` 產生與 `wrangler d1 export` 同格式的 SQL 傾印檔（232 個陳述式），
在乾淨的環境上依 [DEPLOYMENT.md](DEPLOYMENT.md) 的步驟操作：

| 步驟                                                 | 結果                                                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `docker compose cp` 把傾印檔放進已停止容器的 `/data` | 成功（根檔案系統唯讀不影響 volume）                                                  |
| `allset import-d1`                                   | 成功；辨識出 80 個已套用的 migration，沒有重複套用                                   |
| 不提供原金鑰就啟動                                   | **拒絕啟動**，日誌說明原因                                                           |
| 在 `.env` 提供原金鑰後啟動                           | 健康；`encryptionKeySource: environment`                                             |
| 匯入的資料                                           | 手動資產金額正確；連線設定 `configured: true`、`credentialsComplete: true`（可解密） |

傾印檔是自行產生的，不是真實的 `wrangler d1 export` 輸出；真實匯出檔可能有這裡沒有涵蓋的差異。

## 5a. GitHub Actions（原生 Ubuntu 24.04）

`.github/workflows/onprem.yml` 在每次推送 `on-premises` 時執行。Run 47756196664（commit `13e436a`）：

| Job           | 內容                                                                                                                                                                  | 結果 |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| Runtime tests | 型別檢查；地端測試 71 項（瀏覽器測試使用 runner 上的 Google Chrome，sandbox 啟用）；上游測試跑在地端 D1 層                                                            | 通過 |
| Docker image  | `docker compose up -d --build`、健康檢查、未登入與錯誤 Host 被拒絕、uid 1000／無 capability／no-new-privileges、只綁 loopback、`allset browser-check`（sandbox 啟用） | 通過 |

這是第一個**不是 Docker Desktop** 的驗證環境：原生 Linux 核心上的 Docker Engine，套用 `seccomp-chromium.json` 後
Chromium sandbox 可以啟動。

第一次執行（`eeb9b71`）時 Runtime tests 的 5 個瀏覽器測試失敗：測試挑到 runner 上的 `/usr/bin/chromium`，
它在 Ubuntu 24.04 沒有 AppArmor 設定而無法建立 sandbox。改為指定 Google Chrome 後通過。
這與容器內的 Chromium 無關（Docker image job 兩次都通過）。

同一次推送也觸發了上游自己的 CI workflow（format、lint、typecheck、後端測試含部署腳本測試、前端測試、建置），
在 `eeb9b71` 上通過。先前在本機容器內失敗的三個部署腳本測試在 GitHub 的 runner 上沒有失敗，
可見那是本機容器環境的差異。

## 5b. MCP OAuth 與雙重驗證：真實瀏覽器（Docker 內的服務）

| 項目                             | 觀察                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------ |
| `/mcp` 未授權時的回應            | 401，`WWW-Authenticate` 帶 `resource_metadata` 指向 protected resource metadata      |
| OAuth 授權請求（未登入）         | 導向登入頁，登入後回到同意頁                                                         |
| 同意頁                           | 顯示用戶端名稱（標示未經驗證）與回傳位址；「讀取」固定勾選，「寫入」未勾選           |
| 按下允許                         | 瀏覽器被導向 `http://127.0.0.1:<port>/callback?code=…&state=…&iss=…`（CSP 沒有擋下） |
| 伺服器日誌                       | `onprem_oauth_authorized … "scopes":"read"`：用戶端要求了 write，但沒勾選就沒有授予  |
| 雙重驗證設定頁                   | 顯示 QR code 與手動輸入用的金鑰                                                      |
| 以另外計算的 TOTP 驗證碼確認     | 啟用成功，顯示 10 組備援碼                                                           |
| 啟用後只輸入密碼                 | 被導向第二步驟；此時呼叫 API 回 401；錯誤的驗證碼回 401                              |
| `allset admin disable-2fa admin` | 停用成功，之後只用密碼即可登入                                                       |

這一輪的最新 CI（run 47759244975，`8f696ef`）兩個 job 都通過。

**之後補上的**：以官方 MCP TypeScript SDK 的用戶端走完整個 OAuth 流程（`oauth-sdk-interop.test.ts`）。
這個測試發現了一個實際的缺口——照規範實作的用戶端沒有途徑取得「同步／寫入」權限——已修正（見 ADR 0002「權限升級」）。

**沒有做的**：以實際的 AI 產品（Claude、ChatGPT、Cursor 等）連線。SDK 互通測試涵蓋協定層，
但不包含各產品自己的行為（例如是否支援權限升級、redirect URI 的形式、是否改用 CIMD）；以實體手機的驗證器 App 掃描 QR code。

## 5c. 前端 e2e（真實瀏覽器 → 地端伺服器）

`onprem/` 下 `npm run test:e2e`。Playwright 啟動一個全新的地端執行個體（暫存目錄、正式的前端 build、
`dist/server.mjs`），以真實的登入頁登入後執行兩組測試：

| 組別                                     | 測試數 | 內容                                                                                                                                                                                                                                                             |
| ---------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onprem`（`onprem/e2e`，不模擬任何 API） | 5      | 未登入導向登入頁、API 回 401、錯誤密碼不能登入；登入後前端對 17 個真實 API 載入總覽／資產／活動／設定，沒有失敗的請求或主控台錯誤；寫入的資料重新整理後仍顯示，跨站寫入被擋；帳號頁建立的唯讀權杖可讀不可寫、撤銷後失效；登出後 session 失效，舊 Cookie 無法重用 |
| `upstream`（`apps/web/e2e`，原封不動）   | 22     | 上游既有的 e2e 改對地端提供的前端執行。上游的測試自己模擬 `/api`，所以這一組驗證的是地端提供的前端 bundle、安全標頭與登入狀態沒有讓上游的主要操作流程壞掉，不是後端                                                                                              |

結果：開發機（Windows、Chrome）28 個全數通過（含 1 個登入的前置步驟）。

限制：

- 沒有涵蓋需要真實銀行的流程（連接器設定後的同步、驗證碼輸入）。
- 開發機上使用系統安裝的 Chrome（`ALLSET_E2E_BROWSER_CHANNEL=chrome`），沒有另外下載 Playwright 的瀏覽器。
- e2e 對的是直接啟動的 Node.js 程序，不是 Docker 容器；容器由 CI 的映像檔檢查與 `browser-check` 驗證。

## 5d. 映像檔瘦身後的驗證

瘦身後的映像檔在與 `compose.yaml` 相同的限制下（非 root、唯讀檔案系統、`cap_drop: ALL`、seccomp）啟動：
健康檢查通過；`allset browser-check` 回報 sandbox 啟用；Chromium 截圖確認繁體、簡體與 canvas 都正常繪製；
`ldd` 檢查 Chromium 與系統函式庫沒有缺少的相依；容器內沒有 `npm`、`yarn`。
沒有在瘦身後的映像檔內重跑整套瀏覽器測試（`browser.test.ts`）；也沒有重新建置 ARM64。

## 5e. 安全審查修正的驗證

| 項目                                 | 結果                                                                                          |
| ------------------------------------ | --------------------------------------------------------------------------------------------- |
| 地端測試                             | 12 個檔案、124 個測試通過                                                                     |
| 上游測試跑在地端 D1（固定 `TZ=UTC`） | 101 個檔案、1166 個測試通過                                                                   |
| 前端 e2e                             | 28 個通過（建立權杖的流程改為需要輸入密碼）                                                   |
| `docker compose config`              | 確認 `ALLSET_ACCEPT_NEW_ENCRYPTION_KEY`、`ALLSET_TIMEZONE`、`TZ=UTC` 會進入容器               |
| 容器內的實際行為                     | 由 CI 的映像檔工作檢查：行程時區、本機可用 MCP 而帶代理標頭的請求被擋、瀏覽器行程環境不含機密 |

**沒有做的**：開發機的 Docker Desktop 當時沒有執行，沒有在本機重建映像檔驗證；
容器層級的檢查只在 GitHub 的 Linux runner 上執行，**Docker Desktop（Windows／macOS）上「本機連線的來源是預設閘道」
這個假設沒有實測**——如果不成立，本機的 MCP 會被誤擋（日誌出現 `onprem_remote_mcp_rejected`），
以 `ALLSET_MCP_LOCAL_PEERS` 補上來源位址即可。`ALLSET_DEBIAN_SNAPSHOT` 的固定套件建置沒有實際建置過。

## 6. ARM64

在 x86-64 主機上以 QEMU 模擬建置與執行 `linux/arm64` 映像檔：

| 項目                                        | 結果                           |
| ------------------------------------------- | ------------------------------ |
| 建置                                        | 成功（映像檔約 1.08 GB）       |
| Node.js、better-sqlite3（arm64 預先編譯檔） | 可載入並執行查詢               |
| 套用全部 80 個 migration、`allset status`   | 成功                           |
| Chromium 156（arm64）啟動，**sandbox 停用** | 成功                           |
| Chromium 啟動，**sandbox 啟用**             | **失敗**：`No usable sandbox!` |

sandbox 的失敗發生在 QEMU 使用者模式模擬之下，這種環境本來就不支援建立 user namespace，
所以這個結果**無法說明**真實 ARM64 硬體上的行為。ARM64 的支援狀態是：可建置、可執行，瀏覽器 sandbox 未知，需要實機驗證。

## 7. 資源使用

全部為實際量測（`docker stats`），環境為 Docker Desktop for Windows，容器記憶體上限 2 GB。

| 項目                        | 數值                                           | 條件                                           |
| --------------------------- | ---------------------------------------------- | ---------------------------------------------- |
| 映像檔大小                  | 725 MB（x86-64；瘦身前 1.05 GB）               | Chromium 本身約 350 MB、Node.js 約 120 MB      |
| 啟動時間                    | 約 7 秒到健康                                  | 全新資料庫，含 80 個 migration；之後的啟動更快 |
| 閒置記憶體                  | 57–62 MiB                                      | 沒有瀏覽器 session                             |
| 閒置 CPU                    | 0.00–0.03%                                     |                                                |
| 閒置程序數                  | 8–12                                           |                                                |
| 一個閒置的 Chromium session | 總計約 230 MiB（+170 MiB）、123 個程序／執行緒 | 只開一個空白頁，沒有載入銀行網站               |
| 全新資料庫大小              | `app.sqlite` 608 KiB、`platform.sqlite` 92 KiB | 套用 migration 後、無資料                      |
| 首次建置時間                | 224 秒                                         | 含下載；之後的增量建置約 10–40 秒              |

**沒有量測**（需要真實同步才有意義）：同步期間的記憶體與 CPU、單次同步耗時、Queue 吞吐量、資料庫成長速度。

硬體需求的估計（**估計值**，依據上面的量測加上經驗餘裕，不是實測的同步負載）：

|        | 最低   | 建議   |
| ------ | ------ | ------ |
| 記憶體 | 2 GB   | 4 GB   |
| CPU    | 2 核心 | 4 核心 |
| 磁碟   | 3 GB   | 10 GB  |

估計的依據：閒置約 60 MiB；每個瀏覽器 session 空白時約 170 MiB，載入銀行的單頁應用程式後預期為數百 MiB；
預設最多同時 2 個 session，但上游的 Queue 一次只同步一家銀行。

## 8. 安全回歸

`host.test.ts` 與 `platform.test.ts` 中屬於安全性質的測試：

- 未登入無法存取任何 API、MCP 或前端檔案
- 用戶端無法偽造主機層的內部憑證；直接呼叫上游 Worker 也會被拒絕
- 以 Cookie 驗證的寫入請求必須同源
- 只回應允許的 Host
- API token 預設唯讀；過期與撤銷立即生效
- 唯讀 token 無法透過 MCP 工具寫入或觸發同步
- API 與 MCP 都不會回傳已儲存的憑證；資料庫內只有密文
- 密碼錯誤 5 次後鎖定；鎖定期間正確的密碼也被拒絕
- 設定權杖錯誤、跨站、弱密碼都無法建立管理員；權杖用後即失效
- 資料庫與金鑰不可在同一個目錄
- 金鑰遺失時拒絕啟動；只有明確同意才換新金鑰
- 金鑰與既有資料不符時拒絕啟動
- 備份被竄改時拒絕還原
- 靜態檔路徑穿越

相依套件弱點已逐一判讀在地端的影響（見 [SECURITY.md](SECURITY.md)「相依套件」）。

**沒有執行**：動態掃描（DAST）、模糊測試、第三方滲透測試。

## 9. 測試的限制

請在解讀上面的結果時記得：

1. **沒有任何真實銀行的測試。** 所有銀行互動都是 mock 或上游的 fixture。
2. 驗證環境是 Docker Desktop for Windows 與 GitHub Actions 的 Ubuntu 24.04。macOS、ARM64 實機與其他 Linux 發行版都沒有測試。
3. AI provider 只測了協定轉接（以假的 HTTP 回應），沒有連接任何真實模型。MCP OAuth 也只以模擬的用戶端測試，沒有與真實的 AI 用戶端連線。
4. 沒有長時間執行的測試（記憶體洩漏、數週的排程穩定性、資料庫成長）。
5. 沒有併發壓力測試。這是個人用的系統，Queue 一次處理一則訊息。
6. 「處理途中被終止」是在測試中模擬的；容器的 SIGKILL 測試只涵蓋「訊息在 Queue 中等待」的情況。
