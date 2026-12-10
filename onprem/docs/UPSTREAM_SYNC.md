# 跟進上游更新

銀行會改版，上游的連接器會跟著修。地端版的價值取決於能不能持續、低成本地跟上。

## 分支結構

```text
TedLin1993/all-set-tw (upstream)
        │  git fetch upstream
        ▼
main ───────────────  只做 fast-forward，永遠等於 upstream/main，不放任何地端修改
        │  git merge main
        ▼
on-premises ────────  地端的長期分支（部署用這個）
        ├── feature/…   需要時從這裡開出的短期分支，完成後合併回來
```

Remote：

```bash
git remote -v
# origin    https://github.com/kcfan041/all-set-tw.git   （你的 fork）
# upstream  https://github.com/TedLin1993/all-set-tw.git （官方）
```

## 為什麼衝突很少

地端的修改分三類，只有第一類會與上游的檔案重疊：

| 類別           | 檔案                                                                                                                                                                                                                                                     | 與上游衝突的機會                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 修改上游檔案   | `apps/worker/src/middleware/access.ts`（+8 −2）、`apps/worker/src/platform/env.ts`（+32）、`.gitignore`（結尾附加 9 行）、`apps/worker/src/sources/cathaybk/{connector,protocol,sync}.ts`（歷史回補，約 +110 −10）與新檔案 `cathaybk/deposit-history.ts` | 低到中：國泰連接器上游改動頻繁，衝突時見下方「衝突處理」 |
| 根目錄的新檔案 | `Dockerfile`、`compose*.yaml`、`.env.example`、`.dockerignore`、`.github/workflows/onprem.yml`                                                                                                                                                           | 只有上游新增同名檔案時                                   |
| `onprem/`      | 全部地端程式碼、測試、文件                                                                                                                                                                                                                               | 無                                                       |

2026-12-10 起另有一組功能性修改（活動頁月份選單列到最早有資料的月份，與地端的歷史回補搭配）：
`apps/web/src/features/activity/ActivityPage.svelte`、`apps/web/src/shared/date-range.ts`、
`apps/web/src/data/activity/queries.ts`、`apps/web/e2e/shell.spec.ts`、
`apps/worker/src/features/activity/{repository,route}.ts`、`apps/worker/src/features/mcp/api.ts`、
`apps/worker/tests/features/activity/earliest-month.test.ts`、`docs/003-frontend-architecture.md`。
其中 `ActivityPage.svelte` 上游改動頻繁，是最可能衝突的檔案；衝突時以上游為準，再把
`activityRange`、`cashFlowMonths`、`months` 改回依 `activityWindowEnd`（獨立的狀態）與 `earliestMonth` 推導，
並補回 `loadedActivity`／`shownActivity`（整組資料一起切換）、`chooseChartMonth`（依位置滾動）與趨勢圖的載入中柱子；
`bankData`、`invoiceData`、`tradeData`、配對與補讀交易都要讀 `shownActivity`，不直接讀各查詢的 `data`。
這組修改與平台無關，適合提交給上游；提交前需要擁有者授權。

沒有修改：根目錄 `package.json`、`package-lock.json`、`wrangler*.toml`、CI workflow、
`scripts/`、國泰以外的連接器。

隨時可以確認：

```bash
git diff --stat main..on-premises -- . ':!onprem' ':!Dockerfile' ':!compose*.yaml' ':!.env.example' ':!.dockerignore' ':!.github/workflows/onprem.yml'
# 應該只列出 access.ts、env.ts、.gitignore 與 cathaybk 的 connector.ts、protocol.ts、sync.ts
```

## 更新流程

### 1. 同步 main

```bash
git fetch upstream --tags
git checkout main
git merge --ff-only upstream/main
git push origin main
```

`--ff-only` 失敗代表 main 上有不該存在的 commit，先查清楚再繼續。

### 2. 看上游改了什麼

```bash
git log --oneline on-premises..main
git diff --stat on-premises...main
```

特別留意這些檔案，它們代表平台介面的變化：

| 檔案                                                      | 代表                               | 地端要做的事                                         |
| --------------------------------------------------------- | ---------------------------------- | ---------------------------------------------------- |
| `apps/worker/src/platform/env.ts`                         | binding 增減                       | 新的 binding 需要在 `onprem/src/runtime.ts` 提供實作 |
| `wrangler.app.toml`                                       | binding、cron、queue consumer 設定 | 對照排程間隔、queue 並行設定、Durable Object 清單    |
| `apps/worker/src/index.ts`                                | Worker 入口                        | 新的 handler（例如 `email`、`tail`）需要接上         |
| `apps/worker/src/middleware/access.ts`                    | 身分驗證                           | 確認 `ONPREM_AUTH` 的 seam 仍在                      |
| `apps/worker/package.json`                                | `@cloudflare/puppeteer` 等版本     | SDK 升級後重跑瀏覽器測試                             |
| `apps/worker/migrations/`                                 | 新的 migration                     | 不需處理；啟動時自動套用                             |
| `apps/worker/src/features/ocr/`、`classification/ai-*.ts` | AI 請求格式                        | 對照 `onprem/src/ai/binding.ts`                      |
| `apps/worker/src/platform/*-egress*.ts`                   | Durable Object 使用的 storage API  | 對照 `onprem/src/platform/durable-objects.ts`        |

### 3. 合併

```bash
git checkout on-premises
git merge main
```

使用 **merge，不使用 rebase**：`on-premises` 是已推送的長期分支，rebase 需要 force push，
也會讓「哪個上游版本搭配哪個地端版本」的歷史消失。

### 4. 相容性檢查

合併後、建置前執行：

```bash
# (a) 有沒有新的 Cloudflare 專屬 import 或 runtime API
git grep -n -E 'from "cloudflare:|HTMLRewriter|caches\.default|WebSocketPair|\bconnect\(' -- apps/worker/src

# (b) Env 的 binding 是否都有地端實作
git diff main~1..main -- apps/worker/src/platform/env.ts wrangler.app.toml   # 依實際範圍調整

# (c) 型別檢查：上游新增了地端沒有提供的 binding 用法時，這裡會失敗
cd onprem && npm ci --ignore-scripts && npm run typecheck
```

(a) 目前的預期結果是四行：三行 `cloudflare:workers`（三個 Durable Object），以及
`sources/browser.ts` 的 `puppeteer.connect(`（Puppeteer 的方法，不是 Workers 的 socket API）。
出現其他結果就需要評估。

### 5. 回歸測試

需要 Node.js 22.12 以上（上游 CI 使用 22；地端映像檔使用 24）。

```bash
# 上游自己的檢查（確認沒有破壞 Cloudflare 部署路徑）
npm ci
npm run format:check
npm run lint
npm run typecheck
npm run test:backend
npm run test:unit

# 地端
cd onprem
npm test                    # 地端 Runtime 的測試
npm run test:upstream-d1    # 上游全部後端測試，改跑在地端的 D1 相容層上
```

`test:upstream-d1` 是最重要的一項：上游每新增一個使用新 SQL 語法或 D1 行為的功能，
它的測試就會自動成為地端 D1 相容層的回歸測試。

### 6. 建置與驗證

```bash
docker compose -f compose.dev.yaml up -d --build      # 隔離的開發環境，不碰正式資料
docker compose -f compose.dev.yaml logs allset        # 確認 migration 套用、onprem_browser_ready
docker compose -f compose.dev.yaml exec allset allset status
docker compose -f compose.dev.yaml down
```

### 7. 部署到正式環境

```bash
docker compose exec allset allset backup before-upgrade
docker compose up -d --build
```

詳見 [DEPLOYMENT.md](DEPLOYMENT.md)「升級」與「版本回退」。

## 衝突處理

| 衝突位置                                     | 處理方式                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/worker/src/middleware/access.ts`       | 以上游版本為準，重新加上 `ONPREM_AUTH` 分支：有 `c.env.ONPREM_AUTH` 時呼叫它的 `verify()`，否則走上游原本的流程。加在 Demo／本機開發的略過判斷之後                                                                                                                                                                                                                                                                     |
| `apps/worker/src/platform/env.ts`            | 以上游版本為準，在 `Env` 介面補回 `ONPREM_AUTH?` 與 `ONPREM_BACKFILL?` 欄位                                                                                                                                                                                                                                                                                                                                            |
| `apps/worker/src/sources/cathaybk/*.ts`      | 以上游版本為準，再補回三處（[ADR 0005](adr/0005-one-shot-history-backfill.md)）：`sync()` 的 `depositLookbackDays` 參數傳到 `scrapeDeposits`；`assertCathayDepositQuery` 對超過 90 天的期間接受 365 到 367 天；`syncCathaybk` 在手動同步讀取並結案 `ONPREM_BACKFILL`；`readCathayDepositQuery` 回傳查詢範本，`scrapeDeposits` 在有 `historyFrom` 時呼叫 `deposit-history.ts`。補不回去時可以整個放棄，只會失去回補功能 |
| `.gitignore`、`.prettierignore`              | 地端沒有修改這兩個檔案；出現衝突代表有人改過，先查原因                                                                                                                                                                                                                                                                                                                                                                 |
| 根目錄新檔案（上游也新增了 `Dockerfile` 等） | 評估上游的版本。若上游開始提供自己的 Docker 支援，優先考慮改用上游的並把地端的差異縮小                                                                                                                                                                                                                                                                                                                                 |
| `package-lock.json`                          | 地端沒有修改根目錄的 lockfile；直接採用上游版本                                                                                                                                                                                                                                                                                                                                                                        |

解決衝突後，一定要跑 `host.test.ts`（驗證身分驗證仍然生效）：

```bash
cd onprem && npm test -- tests/host.test.ts
```

## 上游變更對地端的影響速查

| 上游的變更                                     | 需要地端跟著改嗎                                                                        |
| ---------------------------------------------- | --------------------------------------------------------------------------------------- |
| 修正或新增連接器                               | 不用。瀏覽器類連接器建議跑一次 `browser.test.ts`                                        |
| 新的 migration                                 | 不用                                                                                    |
| 新的 API 路由、前端頁面                        | 不用（新路由自動受主機層驗證保護）                                                      |
| 新增**不需登入**的公開路由                     | 要：主機層預設會擋下，需在 `onprem/src/http/host.ts` 明確放行                           |
| 新的 MCP 工具                                  | 不用。權限依它內部呼叫的 HTTP 方法判斷；直接讀寫資料庫的寫入工具需要檢查 scope 是否涵蓋 |
| 新的 Queue 訊息類型                            | 不用（訊息內容是不透明的 JSON）                                                         |
| 新的 binding（KV、R2、新的 Durable Object…）   | 要：在 `onprem/src/` 實作並在 `runtime.ts` 接上                                         |
| 改用新的 AI 模型或請求格式                     | 可能要：對照 `onprem/src/ai/binding.ts` 的兩種請求格式                                  |
| 升級 `@cloudflare/puppeteer`                   | 跑 `browser.test.ts`；協定有變就更新 `onprem/src/browser/binding.ts`                    |
| 修改 `wrangler.app.toml` 的 cron 或 queue 設定 | 對照 `ALLSET_SCHEDULER_INTERVAL_MINUTES` 的預設值與 Queue 的並行設定                    |
| 修改加密方式（`platform/crypto.ts`）           | 上游會處理資料遷移；地端的金鑰管理不受影響，但要確認 `platform.test.ts` 通過            |

關於 MCP 寫入工具：目前上游所有會寫入的工具都經由 `/api`（`callApi`），因此受 token scope 限制。
若未來出現直接寫資料庫而不經 `/api` 的工具，唯讀 token 也能呼叫它——合併後請檢查
`apps/worker/src/features/mcp/route.ts` 中 `readOnlyHint: false` 的工具。

## 版本管理

- `on-premises` 上的每個 merge commit 對應一個上游版本；以 tag 標記可部署的狀態，
  建議格式 `onprem-<上游版本>-<序號>`，例如 `onprem-v1.9.1-1`。
- 建置映像檔時傳入版本資訊，啟動日誌與 `/app/build-info.json` 會記錄：

  ```bash
  ALLSET_BUILD_COMMIT=$(git rev-parse HEAD) \
  ALLSET_BUILD_UPSTREAM_VERSION=$(git describe --tags --abbrev=0 main) \
  docker compose build
  ```

- 正式環境固定在某個 tag 或 commit，更新一律經過上面的流程；不要讓正式環境自動追蹤分支。

## 上游的自動更新機制與地端的關係

上游有兩個自動更新機制，都**只影響 Cloudflare 部署**：

- `.github/workflows/sync-upstream.yml`：在 fork 上定期把上游合併進來。GitHub 預設會停用 fork 上的排程 workflow；
  即使啟用，它更新的是 fork 的 `main`，不會動到 `on-premises`，也不會觸發地端的任何部署。
- `scripts/cloudflare-build.mjs`：在 Workers Builds 中改用上游最新版本建置。地端不使用這個腳本。

地端沒有任何自動更新：映像檔只在你執行 `docker compose build` 時改變。

## 貢獻回上游

地端對上游的修改刻意設計成可以獨立提交的形式：`ONPREM_AUTH` 是一個與平台無關的驗證 seam，
對 Cloudflare 部署沒有行為變化。若上游願意接受，`on-premises` 與 `main` 的差異會只剩下新增的檔案。

其他值得討論的方向（目前都**沒有**實作，也沒有向上游提出）：

- 前端的 MCP 教學與更新提示依部署平台顯示不同內容。
- 瀏覽器忙碌等錯誤訊息不寫死「Cloudflare」。
- 在 `/api/runtime` 回報部署平台，讓前端可以顯示地端的帳號管理連結。

是否提交 Pull Request 由 repository 擁有者決定；這個移植工作沒有向上游提交任何東西。

## 目前與上游的不相容之處

| 項目                               | 說明                                                                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------- |
| `Env.ONPREM_AUTH`                  | 地端新增的選用欄位。上游不認識它，但也不受影響                                                |
| MCP 驗證方式                       | 上游：Cloudflare Access（含 Managed OAuth）。地端：內建的 OAuth 2.1 授權伺服器與 Bearer token |
| 前端的 Cloudflare 專屬說明文字     | 未修改，在地端顯示時不適用                                                                    |
| `releases.json`／About 頁的 commit | 地端建置不帶 `.git`，commit 顯示為「未知」                                                    |
