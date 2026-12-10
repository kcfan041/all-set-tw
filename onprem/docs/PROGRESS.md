# 開發進度

> 接手或恢復工作時，依序閱讀：根目錄 `AGENTS.md` → 本檔 → [MIGRATION_PLAN.md](MIGRATION_PLAN.md) →
> [ARCHITECTURE.md](ARCHITECTURE.md) → [ADR 0001](adr/0001-node-host-with-platform-adapters.md) →
> `git status` → `git log --oneline main..on-premises`。
> 已驗證的技術決策不要重新調查，除非出現新的證據。

最後更新：2026-12-07

## 目前狀態

**Phase 0–10 的可自動化部分已完成，核心移植沒有未完成的項目。** 其後依 repository 擁有者的指示新增了 MCP OAuth 與登入雙重驗證。

工作方式（擁有者於 2026-12-07 指示）：功能優先級、技術選型與可逆的架構決策自行判斷，記錄於 ADR 與本檔，不逐項詢問；
只有涉及真實金融憑證、付費服務、外部帳號授權、公開網路部署或不可逆操作時才停下來。核心移植功能優先於附加功能。

原本的摘要： 平台層（Runtime、資料庫、Queue、排程、瀏覽器、身分驗證、Docker）
已實作並通過測試。剩下的工作都需要人工介入：以真實銀行帳戶驗證、在其他主機平台驗證、以真實模型評估 AI。

- 分支：`on-premises`（已推送到 `origin`，即 `kcfan041/all-set-tw`）
- 上游基準：`main` = `upstream/main` = v1.9.1（`54cc6bc7`）
- 沒有向上游提交任何 PR、沒有建立 release、沒有對外部署。

## 已完成

| Phase  | 項目                                                                                                                                                                           | Commit           |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| 0      | Fork、clone、`upstream` remote、`on-premises` 分支；確認 MIT 授權                                                                                                              | —                |
| 1      | Baseline：上游測試在 Windows 與 Linux 的結果；原始碼與 Cloudflare 依賴調查                                                                                                     | —                |
| 2      | 決定採用 Node.js 主機 + binding Adapter                                                                                                                                        | ADR 0001         |
| 5      | 上游唯一的修改：`accessMiddleware` 的 `ONPREM_AUTH` seam                                                                                                                       | `0496752`        |
| 3–5、7 | `onprem/`：D1 相容層、migration、Queue、排程器、瀏覽器、AI、Durable Object、靜態檔、身分驗證、金鑰、備份、CLI、測試                                                            | `54bf218`        |
| 8      | Dockerfile、compose、seccomp 設定、啟動時瀏覽器自我檢測、正常關機標記                                                                                                          | `1e609e5`        |
| 9      | 啟動時確認金鑰與既有資料相符                                                                                                                                                   | `799fc62`        |
| 10     | 文件                                                                                                                                                                           | `173c3e6` 及之後 |
| 後續   | 擋下 Chromium 的背景連線（封包擷取驗證）；`browser-check --hold`                                                                                                               | `eeb9b71`        |
| 後續   | 相依套件弱點判讀；地端 CI workflow（原生 Ubuntu 24.04 上通過）                                                                                                                 | `13e436a`        |
| 後續   | MCP 的內建 OAuth 2.1 授權伺服器；遠端 MCP 預設關閉（[ADR 0002](adr/0002-builtin-oauth-for-mcp.md)）                                                                            | `eea1659`        |
| 後續   | 登入雙重驗證：TOTP 與備援碼（[ADR 0003](adr/0003-totp-two-factor-login.md)）                                                                                                   | `a4e3ad6`        |
| 後續   | 以官方 MCP SDK 用戶端做 OAuth 互通測試；補上 `insufficient_scope` 權限升級（ADR 0002 增補）                                                                                    | 本次提交         |
| 後續   | 映像檔瘦身（1.05 GB → 725 MB）；前端 e2e 對地端伺服器（地端流程 5 項 + 上游既有的 e2e）                                                                                        | 本次提交         |
| 後續   | 外部安全審查的 11 項問題（時區、開放重導向、MCP 閘門、憑證撤銷、佇列復原等），見 [SECURITY.md](SECURITY.md)「安全審查後的修正」與 [ADR 0004](adr/0004-process-timezone-utc.md) | 本次提交         |

## 關鍵技術決策（都已有依據，不需重新討論）

| 決策                                                                                | 依據                                                                                                  |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Node.js 主機，而非 workerd／Miniflare                                               | 上游記錄本機 workerd 無法與中信完成 TLS；Miniflare 的 Queue 不持久化；AI 與 Access 無本機實作。見 ADR |
| 把 Cloudflare 的 binding 型別當作 Adapter 介面，不另建抽象層                        | 上游所有平台存取都經過 `Env`；另建抽象需修改數百個檔案                                                |
| 不替換 `@cloudflare/puppeteer`，改為實作 binding 那一側的協定                       | SDK 只透過 `binding.fetch()` 溝通；17 個連接器檔案完全不動                                            |
| better-sqlite3，而非 `node:sqlite`                                                  | 需要 `stmt.readonly`／`stmt.reader` 才能正確回報 `meta.changes`；有成熟的同步交易與 `VACUUM INTO`     |
| `app.sqlite` 與 `platform.sqlite` 分開                                              | 前者 schema 與 D1 完全一致，可互相匯入匯出                                                            |
| `onprem/` 是獨立 npm 專案，不加入根目錄 workspaces                                  | 根目錄 `package.json` 與 lockfile 零修改 → 合併上游零衝突，Workers Builds 不受影響                    |
| 主機層驗證 + 上游 middleware 再驗一次（短效 HMAC 憑證）                             | MCP 在 Worker 內部呼叫 `/api` 時只轉送 `Cf-Access-Jwt-Assertion` 與 `Cookie`                          |
| Chromium sandbox 保持啟用，以自訂 seccomp 設定放行 4 個系統呼叫                     | 實測：Docker 預設 seccomp 下 sandbox 無法啟動；自訂設定 + `cap_drop: ALL` 可以                        |
| AI 預設停用；分類另需 `AI_ALLOW_FINANCIAL_DATA`                                     | 分類會送出交易資料                                                                                    |
| 分類被停用時回報上游的「額度用完」錯誤碼（3036）                                    | 其他錯誤會讓上游把交易永久標成無法分類                                                                |
| MCP OAuth 內建於主機層，不外接 IdP；不透明 token、開放的動態註冊加限制、不支援 CIMD | 不得強制依賴第三方；CIMD 需要伺服器主動抓取外部 URL（SSRF）。見 ADR 0002                              |
| 遠端 MCP 以獨立開關控制（`ALLSET_MCP_REMOTE_ENABLED`，預設關閉）                    | 網頁介面對外不應連帶讓 MCP 對外                                                                       |
| 雙重驗證採 TOTP + 備援碼；WebAuthn 延後                                             | 現有頁面不使用 JavaScript，且 WebAuthn 在區域網路 IP 上不可用。見 ADR 0003                            |

## 映像檔瘦身的決定（1.05 GB → 725 MB）

| 作法                                                                   | 省下          | 依據與風險                                                                                                                                      |
| ---------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 移除 Mesa 的 DRI 驅動與只有它需要的 LLVM、Z3                           | 約 165 MB     | Chromium 以 headless 執行，繪圖走內建的 SwiftShader。瘦身後 `browser-check`（sandbox 啟用）通過，文字與 canvas 截圖正常，`ldd` 沒有缺少的函式庫 |
| CJK 字型由 `fonts-noto-cjk` 改為 `fonts-wqy-microhei`                  | 約 85 MB      | 繁體、簡體都能排版（已截圖確認）。驗證碼是銀行提供的圖片，與字型無關。可逆：`--build-arg CJK_FONT_PACKAGE=fonts-noto-cjk`                       |
| 移除圖示佈景、Vulkan 驗證層、文件與 man page（保留各套件的 copyright） | 約 65 MB      | 執行期不使用                                                                                                                                    |
| 移除 npm、corepack、yarn 與 Node.js 標頭檔；最後一個階段壓成單一層     | 約 25 MB      | 執行期不需要套件管理工具，少一個攻擊面。代價：映像檔不再與基底映像檔共用層                                                                      |
| **不做**：改用 `chromium-headless-shell`                               | （約 150 MB） | 舊式 headless 與一般瀏覽器的行為差異較大，容易被銀行網站辨識為自動化；沒有真實銀行可以驗證，不值得冒這個險                                      |

## 途中發現並修正的問題

| 問題                                                                    | 發現方式                                   | 修正                                                  |
| ----------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------- |
| `?NNN` 編號參數在 better-sqlite3 是具名參數，直接依位置綁定會失敗       | 把上游測試跑在地端 D1 層上，118 個測試失敗 | `d1/database.ts`：偵測後改以 `{ "1": … }` 綁定        |
| `better-sqlite3` 在 Docker 內被 `npm ci` 觸發 `node-gyp rebuild` 而失敗 | 第一次建置映像檔                           | 套件已內含各平台的預先編譯檔；改用 `--ignore-scripts` |
| 前端引用 `images/mcp-*.png`，被 `.dockerignore` 排除                    | 映像檔建置失敗                             | 只排除不需要的圖片                                    |
| 正常停止後 `restore` 仍判定服務在執行（心跳未過期）                     | 在 Docker 內實際操作還原流程               | 關機時寫入 `server_state=stopped` 標記                |
| 關閉瀏覽器 session 時 SDK 會印出 `TargetCloseError`                     | Linux 容器內的測試輸出                     | DELETE 時先給瀏覽器 750 ms 自行結束                   |
| 資料庫檔案權限為 0644                                                   | 檢查容器內的檔案                           | 啟動時 `umask(077)`                                   |
| 金鑰與資料不符時仍會啟動，直到同步才失敗                                | 在 Docker 內演練 D1 匯入流程               | 啟動時確認金鑰至少能解開一筆既有設定，否則拒絕啟動    |

| 照規範實作的 MCP 用戶端永遠拿不到「同步／寫入」：401 只提示 `read`，缺少 scope 時又只回工具錯誤文字（HTTP 200），用戶端沒有機會要求更多權限 | 以官方 MCP SDK 的用戶端做互通測試 | OAuth 的 MCP 請求缺少 scope 時回 `403 insufficient_scope` 並指出需要的 scope；API token 的行為不變 |

| 行程時區設為 Asia/Taipei，上游以 UTC 為前提：集保與電子發票的日期偏一天。上游測試在 Asia/Taipei 下照樣通過，所以先前沒發現 | 外部審查（附重現案例） | 行程固定 UTC；使用者時區改用 `ALLSET_TIMEZONE`（ADR 0004） |
| `next=/%09/evil.example` 可導向外部；遠端 MCP 閘門只看 Host；改密碼後權杖仍有效；復原指令的變數傳不進容器；Chromium 繼承環境變數；資料庫錯誤可讓佇列停擺 | 外部審查 | 逐項修正並加回歸測試，見 SECURITY.md 的對照表 |

## 測試結果摘要

詳見 [TEST_REPORT.md](TEST_REPORT.md)。

- 上游後端測試跑在地端 D1 相容層：101 個檔案、1166 個測試，全數通過。
- 地端測試：12 個檔案、124 個測試，全數通過（含真實 Chromium、端到端同步管線（銀行端為 mock）、MCP OAuth、官方 MCP SDK 用戶端互通與雙重驗證）。
- 上游的 format／lint／typecheck／後端測試／前端單元測試／建置在 `on-premises` 分支上的結果與 baseline 相同。
- 前端 e2e（真實瀏覽器對真正啟動的地端伺服器）：地端專屬流程與上游既有的 e2e 全數通過。
- Docker：乾淨建置、啟動、重啟與重建後資料保留、備份還原、優雅關機、非 root 與 sandbox，皆實際驗證。
- GitHub Actions（原生 Ubuntu 24.04）：地端測試與 Docker 映像檔檢查通過；上游自己的 CI 在同一個 commit 上也通過。
- 閒置時的封包擷取：0 個對外封包（修正 Chromium 背景連線之後）。

## 尚未完成

### 需要人工介入（Blocked）

| 項目                                                                | 阻礙                                               | 解除條件                                                                                     |
| ------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 真實銀行登入與同步（全部 22 個來源）                                | 開發過程不使用真實帳密，也不對金融機構發自動化請求 | 帳戶持有人依 [COMPATIBILITY_MATRIX.md](COMPATIBILITY_MATRIX.md) 的人工驗收清單在正式環境執行 |
| 其他 Linux 發行版上的 Chromium sandbox（Ubuntu 24.04 已由 CI 驗證） | 沒有其他發行版的環境                               | 在該主機執行 `docker compose up -d` 並檢查 `onprem_browser_ready`                            |
| ARM64 實機                                                          | 只有 QEMU 模擬；模擬下 sandbox 無法啟動            | 在 ARM64 主機或 Apple Silicon 上驗證                                                         |
| macOS                                                               | 沒有 macOS 環境                                    | 在 Docker Desktop for macOS 上驗證                                                           |
| AI 的實際效果                                                       | 沒有設定任何模型                                   | 以選定的模型測試驗證碼辨識率與分類品質                                                       |
| 真實 D1 匯出檔的匯入（合成的傾印檔已在 Docker 內驗證）              | 沒有 Cloudflare 帳號                               | 以 `wrangler d1 export` 的輸出執行 `allset import-d1`                                        |
| Web Push 實際送達                                                   | 需要瀏覽器訂閱與推播服務                           | 在瀏覽器訂閱後觸發一次同步通知                                                               |

### 試作中：歷史回補（2026-12-10）

上游固定只同步最近 3 個月。擁有者要求以國泰世華試作回補，決定與限制見
[ADR 0005](adr/0005-one-shot-history-backfill.md)：`allset backfill request cathaybk` 之後的下一次手動同步，
臺幣存款明細改查網銀的「近 1 年」。這是第一次修改連接器（三個檔案，共 +32 −3）。
擁有者已用真實帳戶跑過近 1 年回補（190 筆）。之後加上 `--from <日期>`，以「近 1 年」的查詢為範本往前分段重送；
**這一段沒有以真實帳戶驗證**，銀行不接受時會停在該段並回報原因，細節見 ADR 0005 的補充。

### 活動頁可瀏覽全部月份（2026-12-10）

擁有者要求活動頁「有多少資料就能往回多久」。後端單次月份區間上限是 12 個月，所以不是把 6 改大，
而是：新增 `GET /api/activity/earliest-month`，月份選單列到最早有資料的月份；選到最近 6 個月以外時，
改載入以該月份結尾的 6 個月。預設行為（最近 6 個月）不變。這是第一次修改上游前端，檔案清單見
[UPSTREAM_SYNC.md](UPSTREAM_SYNC.md)。已由後端測試與 e2e 驗證。

同日稍後改為滾動式視窗：第一版讓最近 6 個月以外的選定月份永遠排在趨勢圖最右邊，每點一次都重新載入。
現在視窗有自己的狀態，點趨勢圖依位置滾動；新區間的五份資料到齊才整組換上，滾動時不出現整頁載入，
也不會把新舊區間的資料混在一起計算。e2e 以延遲的回應驗證全程沒有出現整頁載入。

### 後續工作（未開始）

見 [MIGRATION_PLAN.md](MIGRATION_PLAN.md)「待辦事項」：WebAuthn／OIDC、前端的平台化說明、
異地備份。
（相依套件弱點評估、封包擷取驗證、CI、映像檔瘦身、前端 e2e 已完成。）

## 已知風險

1. **地端的銀行相容性完全未經真實驗證。** 這是最大的未知數。來源 IP、TLS 指紋、Chromium 版本都與 Cloudflare 不同。
2. Chromium sandbox 依賴主機允許非特權 user namespace；不允許時使用者必須在「調整主機」與「關閉 sandbox」之間選擇。
3. 沒有多因素驗證；對外開放前需要額外的保護層。
4. 上游新增 binding 時地端需要跟進；`typecheck` 會提示，但需要人去實作。

## 修改的關鍵檔案

上游檔案（僅此兩個）：

- `apps/worker/src/middleware/access.ts`
- `apps/worker/src/platform/env.ts`

新增：

- `onprem/**`
- `Dockerfile`、`.dockerignore`、`.env.example`
- `compose.yaml`、`compose.dev.yaml`、`compose.override.example.yaml`

## 開發環境的殘留物（在本機，不在 repository）

驗證用的 Compose project（`all-set-verify`、`all-set-clean`）與它們的 volume 已在驗證結束後移除；
裡面只有虛構的測試資料。開發機上可能還留著：

- 映像檔 `all-set-tw-onprem:local`：最終版本，刻意保留，`docker compose up -d` 可以直接使用。
- 映像檔 `all-set-tw-onprem:arm64-verify`、`allset-build:verify`：驗證用，可以刪除。
- 三個卡在 `Created` 狀態的容器（`kind_hertz`、`allset-t2`、`allset-t4`）：
  起因是 Docker Desktop 對 `H:` 的 bind mount 卡住，與本專案無關；重新啟動 Docker Desktop 後即可 `docker rm`。

正式環境的 project 名稱是 `all-set`（volume `all-set_allset-data`、`all-set_allset-secrets`），
開發過程沒有建立過它。

## 下一步

1. 由 repository 擁有者檢視 `on-premises` 分支與本目錄的文件。
2. 在正式要使用的主機上 `docker compose up -d`，完成首次設定並**備份加密金鑰**。
3. 從一家銀行開始，依人工驗收清單驗證，把結果填回 [COMPATIBILITY_MATRIX.md](COMPATIBILITY_MATRIX.md)。
4. 決定是否向上游提出 `ONPREM_AUTH` seam 的 PR（需擁有者授權）。
