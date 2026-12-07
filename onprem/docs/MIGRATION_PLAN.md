# 移植計畫

上游基準：v1.9.1（`54cc6bc7`）。架構決策見 [ADR 0001](adr/0001-node-host-with-platform-adapters.md)，
目前進度見 [PROGRESS.md](PROGRESS.md)。

## 目標與範圍

讓使用者只需要 Docker 就能執行完整的 ALL SET，不依賴任何 Cloudflare 雲端服務；
同時保留 Cloudflare 部署能力，並把跟進上游的成本降到最低。

本階段**不做**：新增功能、重新設計 UI、多使用者、叢集化、發佈映像檔到 registry、向上游提交 PR。

## 原則

1. 上游的業務邏輯與連接器不修改。平台差異全部在 binding 之下處理。
2. 地端程式碼集中在 `onprem/`，是獨立的 npm 專案，不進入根目錄的 workspaces 與 lockfile。
3. 預設值必須是安全的：只綁 loopback、需要登入、AI 關閉、瀏覽器 sandbox 啟用、沒有預設金鑰或密碼。
4. 沒有實際驗證過的東西不標示為完成。

## 階段與狀態

原始計畫是 Phase 0–10。實際執行時調整了順序：**Phase 5（身分驗證）提前到 Phase 3 之後**，
因為沒有驗證層就無法安全地啟動 HTTP 伺服器做任何端到端測試；**Phase 8（Docker）在 Phase 6、7 之前先做出可用版本**，
因為 Chromium sandbox 的行為只能在容器內確認，而它決定了瀏覽器 Adapter 的設計是否成立。

| Phase | 內容                                              | 狀態                        | 產出                                                                                 |
| ----- | ------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------ |
| 0     | Fork、clone、remote、`on-premises` 分支、授權確認 | 完成                        | fork `kcfan041/all-set-tw`；MIT                                                      |
| 1     | Baseline 測試、原始碼調查、依賴清單               | 完成                        | [TEST_REPORT.md](TEST_REPORT.md)、[DEPENDENCY_INVENTORY.md](DEPENDENCY_INVENTORY.md) |
| 2     | 架構決策                                          | 完成                        | [ADR 0001](adr/0001-node-host-with-platform-adapters.md)                             |
| 3     | Node 主機、D1 相容層、migration、持久化           | 完成                        | `onprem/src/d1/`、`runtime.ts`、`main.ts`                                            |
| 4     | Queue、排程器、瀏覽器                             | 完成                        | `onprem/src/queue/`、`platform/scheduler.ts`、`browser/`                             |
| 5     | 身分驗證、金鑰管理、存取控制                      | 完成                        | `onprem/src/auth/`、`http/`、`secrets.ts`                                            |
| 6     | 銀行連接器相容性                                  | **部分完成**                | 原始碼相容與 mock 測試完成；真實銀行驗證全部待辦（見下）                             |
| 7     | AI provider、MCP                                  | 完成（AI 未以真實模型驗證） | `onprem/src/ai/`；MCP 經 Bearer token                                                |
| 8     | Docker 封裝                                       | 完成                        | `Dockerfile`、`compose*.yaml`、seccomp 設定                                          |
| 9     | 整合測試、安全檢查、資源量測                      | 完成（範圍見 TEST_REPORT）  | [TEST_REPORT.md](TEST_REPORT.md)、[SECURITY.md](SECURITY.md)                         |
| 10    | 文件、最終驗證                                    | 完成                        | 本目錄                                                                               |

## Cloudflare 服務的替代方案（最後採用的）

| 原始服務          | 採用                                      | 沒有採用的候選與原因                                                                              |
| ----------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Workers           | Node.js 24                                | workerd：見 ADR                                                                                   |
| D1                | SQLite（better-sqlite3）                  | PostgreSQL：需要改寫 Drizzle schema 與所有 raw SQL，且個人用量不需要                              |
| KV、R2            | 不需要                                    | 上游沒有使用                                                                                      |
| Queues            | SQLite 持久化 Queue                       | BullMQ／Redis：多一個容器，換不到這個規模需要的東西                                               |
| Cron Triggers     | 程序內排程器                              | 系統 cron：需要另一個程序或 sidecar                                                               |
| Browser Rendering | 同容器內的 Chromium + 相同的 binding 協定 | Playwright：需要改寫 17 個連接器檔案；獨立的瀏覽器容器：多一個網路攻擊面，且 session 管理要跨容器 |
| Workers AI        | 可替換 provider，預設停用                 | 內建本機模型：映像檔會大數 GB，不是每個人都需要                                                   |
| Cloudflare Access | 主機層的帳號、session、API token          | OIDC：實作量較大，列為後續                                                                        |
| Secrets           | secrets volume／Docker secrets／環境變數  | —                                                                                                 |
| Cloudflare Tunnel | 不提供；文件說明反向代理與 VPN            | —                                                                                                 |

結果是**單一容器、兩個 SQLite 檔、兩個 volume**。

## 待辦事項

依重要性排序。前兩項需要 repository 擁有者或真實帳戶，無法由自動化完成。

### 需要人工介入

1. **真實銀行驗證**：依 [COMPATIBILITY_MATRIX.md](COMPATIBILITY_MATRIX.md) 的人工驗收清單，逐一以真實帳戶測試。
   在此之前，不應把任何資料來源視為已在地端支援。
2. **macOS 與其他 Linux 發行版的驗證**。Ubuntu 24.04（Docker Engine）已由 CI 驗證，包含 Chromium sandbox。
3. **ARM64 實機驗證**。
4. **以真實模型評估 AI**：驗證碼辨識率、分類品質，並給出建議的模型。
5. **D1 匯入**：以真實的 `wrangler d1 export` 輸出檔驗證搬遷流程。

### 後續工作

6. ~~MCP 的 OAuth。~~ 已完成：內建 OAuth 2.1 授權伺服器，見 [ADR 0002](adr/0002-builtin-oauth-for-mcp.md)。後續：以真實用戶端驗證；視需要支援 Client ID Metadata Documents。
7. ~~登入的多因素驗證（TOTP）。~~ 已完成，見 [ADR 0003](adr/0003-totp-two-factor-login.md)。後續：WebAuthn／Passkey、選用的 OIDC 整合。
8. 前端依部署平台顯示正確的 MCP 教學與帳號管理連結（需要修改上游前端，適合以 PR 方式貢獻）。
9. ~~逐一評估 `npm audit` 回報的相依套件弱點。~~ 已完成，見 [SECURITY.md](SECURITY.md)「相依套件」。後續：追蹤上游升級。
10. ~~縮小映像檔。~~ 已完成：1.05 GB → 725 MB，見 [PROGRESS.md](PROGRESS.md)。再往下需要換掉完整的 Chromium（例如 headless shell），會影響銀行網站的相容性，不做。
11. ~~以封包擷取確認閒置時沒有非預期的對外連線。~~ 已完成；過程中發現並擋下 Chromium 的背景連線，見 [EXTERNAL_DEPENDENCIES.md](EXTERNAL_DEPENDENCIES.md)。
12. ~~執行前端的 Playwright e2e（`apps/web/e2e`）對地端伺服器。~~ 已完成：`npm run test:e2e`（`onprem/`），見 [TEST_REPORT.md](TEST_REPORT.md)。
13. 把備份自動複製到 volume 之外的機制（目前由使用者手動 `docker compose cp`）。
14. ~~CI：在 fork 上為 `on-premises` 分支加上地端測試與映像檔建置的 workflow。~~ 已完成：`.github/workflows/onprem.yml`。

## 風險

| 風險                                            | 可能性         | 影響                                 | 緩解                                                                        |
| ----------------------------------------------- | -------------- | ------------------------------------ | --------------------------------------------------------------------------- |
| 銀行因來源 IP 或 TLS 指紋不同而拒絕地端連線     | 未知（未驗證） | 個別來源無法同步                     | 真實驗證；上游已有 Node relay 的先例顯示 Node `fetch` 至少對中信可行        |
| Chromium 版本與 Cloudflare 的差異造成連接器失效 | 低到中         | 個別瀏覽器類來源                     | 連接器使用標準 Puppeteer API；真實驗證                                      |
| 上游新增地端沒有的 binding                      | 中（長期）     | 新功能在地端無法使用，或型別檢查失敗 | [UPSTREAM_SYNC.md](UPSTREAM_SYNC.md) 的檢查流程；`typecheck` 會在建置前發現 |
| `@cloudflare/puppeteer` 改變 binding 協定       | 低             | 所有瀏覽器類來源                     | `browser.test.ts`；協定只有 6 個端點                                        |
| 使用者遺失加密金鑰                              | 中             | 需要重新輸入所有銀行帳密             | 首次設定流程與文件多次提醒；拒絕以新金鑰靜默覆蓋                            |
| 主機不支援 user namespace，使用者關閉 sandbox   | 中             | 瀏覽器隔離降低                       | 啟動時自我檢測並說明；關閉是明確選擇且每次啟動有警告                        |
| SQLite 檔案損毀（斷電、磁碟問題）               | 低             | 資料遺失                             | WAL + `synchronous=FULL`；每日備份；備份含完整性驗證                        |
