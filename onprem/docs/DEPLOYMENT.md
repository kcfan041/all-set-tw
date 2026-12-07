# 地端部署指南

適用對象：想在自己的電腦或家用伺服器上執行 ALL SET、不使用 Cloudflare 的使用者。

## 需求

|        | 最低                                                          | 建議   |
| ------ | ------------------------------------------------------------- | ------ |
| CPU    | 2 核心（x86-64 或 ARM64）                                     | 4 核心 |
| 記憶體 | 2 GB 可用                                                     | 4 GB   |
| 磁碟   | 3 GB（映像檔約 1.05 GB，其餘為資料與備份）                    | 10 GB  |
| 軟體   | Docker Engine 24+ 與 Docker Compose v2.24+，或 Docker Desktop | 同左   |

數字的來源與量測方式見 [TEST_REPORT.md](TEST_REPORT.md)「資源使用」。使用本機 AI 模型（Ollama）時，
請另外依模型需求準備記憶體或 GPU。

不需要：Cloudflare 帳號、Cloudflare API Token、Node.js、任何雲端服務。

## 安裝

```bash
git clone https://github.com/kcfan041/all-set-tw.git
cd all-set-tw
git checkout on-premises
docker compose up -d
```

第一次會在本機建置映像檔（實測約 4 分鐘，視網路速度而定）。之後啟動只需要幾秒。

## 首次設定

1. 取得設定權杖：

   ```bash
   docker compose logs allset
   ```

   日誌裡會有一段：

   ```text
   ================================================================
    ALL SET 首次設定
    請開啟 http://localhost:8787/onprem/setup 建立管理員帳號
    設定權杖：xxxxxxxxxxxxxxxxxxxxxxxx
   ================================================================
   ```

2. 開啟 <http://localhost:8787/onprem/setup>，輸入設定權杖，建立管理員帳號（密碼至少 12 個字元）。
3. 完成後會直接登入並進入 ALL SET。到「設定」新增銀行、信用卡、電子發票等資料來源。
4. **備份加密金鑰**（重要）：

   ```bash
   docker compose exec allset cat /secrets/config-encryption-key
   ```

   把這個值存到密碼管理器。遺失之後，已儲存的銀行連線設定無法解密。

設定權杖在建立帳號後失效。還沒建立帳號就重新啟動的話，會產生新的權杖；也可以用
`docker compose exec allset allset setup-token` 重新產生。

> 銀行帳號密碼只在登入後的網頁介面輸入。請不要寫進 `.env`、指令列、聊天訊息或任何檔案。

## 設定

所有設定都是選填。需要調整時：

```bash
cp .env.example .env
# 編輯 .env
docker compose up -d
```

### 環境變數

| 變數                                      | 預設值        | 說明                                                                         |
| ----------------------------------------- | ------------- | ---------------------------------------------------------------------------- |
| `ALLSET_BIND_ADDRESS`                     | `127.0.0.1`   | Docker 對外綁定的位址。`127.0.0.1` 表示只有本機可以連線                      |
| `ALLSET_PORT`                             | `8787`        | 對外的 port                                                                  |
| `ALLSET_PUBLIC_URL`                       | 無            | 使用者實際輸入的網址。HTTPS 反向代理後方必須設定                             |
| `ALLSET_ALLOWED_HOSTS`                    | 無            | 額外允許的主機名稱（逗號分隔）。預設只接受 `localhost`、`127.0.0.1`、`[::1]` |
| `ALLSET_TRUST_PROXY`                      | `false`       | 只在可信任的反向代理後方設為 `true`                                          |
| `ALLSET_SESSION_TTL_HOURS`                | `336`         | 登入有效時間                                                                 |
| `CONFIG_ENCRYPTION_KEY`／`_FILE`          | 自動產生      | 加密金鑰。見 [SECURITY.md](SECURITY.md)                                      |
| `GENERATED_CONFIG_ENCRYPTION_KEY`         | 無            | 從 Cloudflare `auto` 模式搬遷時填入原金鑰                                    |
| `ALLSET_ACCEPT_NEW_ENCRYPTION_KEY`        | `false`       | 金鑰確定遺失時，明確同意改用新金鑰                                           |
| `AI_PROVIDER`                             | `disabled`    | `disabled`、`ollama`、`openai`、`cloudflare`                                 |
| `AI_BASE_URL`                             | 依 provider   | OpenAI-compatible API 的網址（含 `/v1`）                                     |
| `AI_API_KEY`／`_FILE`                     | 無            | API 金鑰                                                                     |
| `AI_VISION_MODEL`                         | 無            | 驗證碼辨識用的模型（需支援圖片）                                             |
| `AI_CLASSIFICATION_MODEL`                 | 無            | 交易分類用的模型                                                             |
| `AI_TIMEOUT_MS`                           | `60000`       | 單次請求逾時                                                                 |
| `AI_CAPTCHA_ENABLED`                      | `true`        | 是否把驗證碼圖片交給模型                                                     |
| `AI_ALLOW_FINANCIAL_DATA`                 | `false`       | 是否允許把交易資料送給模型做分類                                             |
| `AI_MAX_TOKENS_PARAMETER`                 | `max_tokens`  | 部分模型需要 `max_completion_tokens`                                         |
| `AI_CLOUDFLARE_ACCOUNT_ID`                | 無            | `AI_PROVIDER=cloudflare` 時需要                                              |
| `TZ`                                      | `Asia/Taipei` | 時區（影響每日備份時間與系統時間）                                           |
| `ALLSET_SCHEDULER_ENABLED`                | `true`        | 排程同步                                                                     |
| `ALLSET_SCHEDULER_INTERVAL_MINUTES`       | `10`          | 排程檢查間隔                                                                 |
| `ALLSET_BACKUP_ENABLED`                   | `true`        | 每日自動備份                                                                 |
| `ALLSET_BACKUP_HOUR`                      | `4`           | 每日備份的時間（時區依 `TZ`）                                                |
| `ALLSET_BACKUP_RETENTION_DAYS`            | `7`           | 自動備份保留天數                                                             |
| `ALLSET_AUTO_MIGRATE`                     | `true`        | 啟動時自動套用資料庫 migration                                               |
| `ALLSET_BROWSER_ENABLED`                  | `true`        | 內建 Chromium                                                                |
| `ALLSET_BROWSER_MAX_SESSIONS`             | `2`           | 同時開啟的瀏覽器數量上限                                                     |
| `ALLSET_BROWSER_SANDBOX`                  | `true`        | Chromium sandbox                                                             |
| `ALLSET_BROWSER_PROXY`                    | 無            | 瀏覽器使用的代理伺服器                                                       |
| `ALLSET_MCP_ENABLED`                      | `true`        | MCP 端點（仍需權杖才能連線）                                                 |
| `VAPID_SUBJECT`                           | 無            | Web Push 的聯絡資訊（`mailto:` 或 `https:`）                                 |
| `ALLSET_MEMORY_LIMIT`／`ALLSET_CPU_LIMIT` | `2g`／`2`     | 容器資源上限                                                                 |
| `ALLSET_SHUTDOWN_GRACE_SECONDS`           | `25`          | 關機時等待進行中同步的秒數                                                   |

時區說明：上游以固定的 UTC+8 計算「台灣的今天」與排程時間，這不受 `TZ` 影響。`TZ` 影響的是
每日備份的執行時間。預設值 `Asia/Taipei` 適合台灣使用者。

## AI 功能

AI 有兩個用途，預設都關閉：

| 用途                       | 傳送的資料                           | 關閉時                                   |
| -------------------------- | ------------------------------------ | ---------------------------------------- |
| 辨識銀行登入頁的圖形驗證碼 | 只有驗證碼圖片                       | 需要驗證碼的銀行，同步時在網頁上手動輸入 |
| 交易自動分類               | 交易摘要、金額、幣別、發票賣方與品項 | 自動分類暫停；可以手動分類或使用分類規則 |

### 使用本機模型（Ollama，資料不離開主機）

1. 把 `compose.override.example.yaml` 的 `ollama` 段落複製到 `compose.override.yaml`。
2. 在 `.env` 設定：

   ```ini
   AI_PROVIDER=ollama
   AI_VISION_MODEL=gemma3:12b
   AI_CLASSIFICATION_MODEL=gemma3:12b
   AI_ALLOW_FINANCIAL_DATA=true
   ```

3. 啟動並下載模型：

   ```bash
   docker compose up -d
   docker compose exec ollama ollama pull gemma3:12b
   ```

模型名稱只是範例。驗證碼辨識需要支援圖片輸入的模型；辨識率與分類品質取決於你選的模型，
**這份文件沒有驗證過任何特定模型的效果**。上游在 Cloudflare 上使用的是 Gemma 4（驗證碼）與 Clef（分類）。

### 使用外部 API

```ini
AI_PROVIDER=openai
AI_BASE_URL=https://api.example.com/v1
AI_API_KEY=sk-...
AI_VISION_MODEL=...
```

只開啟驗證碼辨識時，送出的只有驗證碼圖片。若再設定 `AI_ALLOW_FINANCIAL_DATA=true` 與
`AI_CLASSIFICATION_MODEL`，你的交易摘要與金額會傳送給這個服務——請確認你接受這一點再開啟。

## 連接 AI 助理（MCP）

1. 登入後開啟 <http://localhost:8787/onprem/account>，建立存取權杖。預設只有讀取權限；
   需要讓 AI 助理觸發同步或修改資料時，再勾選對應的權限。權杖只顯示一次。
2. 在 AI 用戶端設定 MCP 伺服器，傳輸方式為 **Streamable HTTP**，並帶上 `Authorization` 標頭。

### 同一台電腦上的用戶端

Claude Code：

```bash
claude mcp add --transport http all-set http://localhost:8787/mcp \
  --header "Authorization: Bearer ast_你的權杖"
```

支援自訂標頭的用戶端（設定檔格式依用戶端而異）：

```json
{
  "mcpServers": {
    "all-set": {
      "type": "http",
      "url": "http://localhost:8787/mcp",
      "headers": { "Authorization": "Bearer ast_你的權杖" }
    }
  }
}
```

只支援 stdio 的用戶端可以透過 `mcp-remote` 之類的轉接工具：

```json
{
  "mcpServers": {
    "all-set": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://localhost:8787/mcp",
        "--header",
        "Authorization: Bearer ast_你的權杖"
      ]
    }
  }
}
```

以 curl 確認連線：

```bash
curl -s http://localhost:8787/mcp \
  -H "Authorization: Bearer ast_你的權杖" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

### 遠端的 AI 服務

雲端的 AI 助理（例如 ChatGPT、claude.ai 的自訂連接器）是從它們的伺服器連到你的 MCP 端點，所以：

- 你的服務必須可以從網際網路以 HTTPS 連線（見下方「對外存取」）。這是使用者必須主動做的決定。
- 這些服務多半要求 **OAuth**。上游在 Cloudflare 上是靠 Access Managed OAuth 提供的；
  地端目前**只支援 Bearer token，不提供 OAuth 授權伺服器**。只接受 OAuth 的用戶端無法直接連線。
  可行的作法是在前面放一個提供 OAuth 的反向代理（例如搭配 OIDC 的 gateway），由它在轉送時附上 Bearer token。
  這個組合尚未驗證。

已實際測試的只有 curl 與測試程式以 Streamable HTTP + Bearer token 連線；上面列出的用戶端設定
是依各用戶端的公開設定格式撰寫，沒有逐一實測。

前端「設定 → MCP」頁面的教學文字是針對 Cloudflare 寫的，在地端請以這一節為準。

## 對外存取

預設只有執行 Docker 的這台電腦可以連線。要從其他裝置使用，請先理解風險：這個服務保存你的銀行憑證。

### 區域網路（HTTP）

```ini
ALLSET_BIND_ADDRESS=0.0.0.0
ALLSET_ALLOWED_HOSTS=192.168.1.20
```

區域網路上的所有裝置都能連到登入頁，且連線沒有加密。只建議在你完全信任的網路上短期使用。

### HTTPS 反向代理（建議）

維持 `ALLSET_BIND_ADDRESS=127.0.0.1`，在同一台主機上以反向代理提供 HTTPS。以 Caddy 為例
（`compose.override.example.yaml` 有對應的服務定義）：

`.env`：

```ini
ALLSET_PUBLIC_URL=https://allset.home.example
ALLSET_TRUST_PROXY=true
```

`Caddyfile`：

```caddyfile
allset.home.example {
    reverse_proxy allset:8787
}
```

設定 `ALLSET_PUBLIC_URL` 為 https 後，系統會自動使用 `Secure` cookie 並送出 HSTS。

### 從外面連回家

建議使用 VPN（WireGuard、Tailscale 等），不要把服務直接放到網際網路上。地端登入目前沒有多因素驗證。
Cloudflare Tunnel 也可以使用，但那等於重新引入對 Cloudflare 的依賴，不是地端部署的必要元件。

## 日常操作

```bash
docker compose ps                         # 狀態（含健康檢查）
docker compose logs -f allset             # 日誌
docker compose exec allset allset status  # migration、Queue、排程、備份概況
docker compose stop allset                # 停止（會等進行中的同步收尾，最多 60 秒）
docker compose up -d                      # 啟動
```

管理指令（`docker compose exec allset allset <指令>`）：

| 指令                                                   | 用途                                      |
| ------------------------------------------------------ | ----------------------------------------- |
| `status`                                               | 整體狀態                                  |
| `browser-check`                                        | 實際啟動一次 Chromium，確認可用           |
| `admin passwd <帳號>`                                  | 重設管理員密碼（忘記密碼時使用）          |
| `admin create <帳號>`                                  | 建立另一個管理員                          |
| `token create <名稱> [--scope sync,write] [--days 90]` | 建立 API／MCP 權杖                        |
| `token list`、`token revoke <id>`                      | 管理權杖                                  |
| `backup [標籤]`、`backup list`、`backup verify <名稱>` | 備份                                      |
| `restore <名稱>`                                       | 還原（需先停止服務）                      |
| `migrate`、`migrate status`                            | 資料庫 migration                          |
| `import-d1 <dump.sql>`                                 | 匯入 Cloudflare D1 的資料（需先停止服務） |
| `redact`                                               | 遮蔽日誌中的敏感資訊（讀取標準輸入）      |

重設密碼的範例（密碼由標準輸入讀取，不會出現在指令列或 shell 歷史）：

```bash
docker compose exec allset allset admin passwd admin
```

## 備份與還原

### 備份了什麼

| 內容                           | 位置                                    | 包含在 `allset backup` |
| ------------------------------ | --------------------------------------- | ---------------------- |
| 金融資料、加密後的銀行連線設定 | `allset-data` volume：`app.sqlite`      | 是                     |
| 管理員帳號、API 權杖、Queue    | `allset-data` volume：`platform.sqlite` | 是                     |
| 加密金鑰、推播金鑰             | `allset-secrets` volume                 | **否**，需另外保管     |

每天自動備份一次（預設台灣時間 04:00 之後的第一個整點），保留 7 天，存放在 `allset-data` volume 的
`backups/` 內。這可以防止誤操作與資料損毀，但**防不了整個 volume 或硬碟損壞**——請定期把備份複製到別處。

### 手動備份並複製到主機

```bash
docker compose exec allset allset backup before-upgrade
docker compose exec allset allset backup list
docker compose cp allset:/data/backups ./allset-backups
```

備份可以在服務執行中進行，取得的是交易一致的快照。

### 還原

```bash
docker compose exec allset allset backup list          # 找出要還原的備份名稱
docker compose stop allset
docker compose run --rm allset allset restore <備份名稱>
docker compose up -d
```

還原前會驗證備份的雜湊與 SQLite 完整性。目前的資料庫不會被刪除，而是移到
`backups/replaced-<時間>/`，還原結果不如預期時可以再搬回來。備份若來自較舊的版本，
啟動時會自動套用較新的 migration。

從主機上的備份還原到全新的環境：

```bash
docker compose up -d && docker compose stop allset     # 建立 volume
docker compose cp ./allset-backups/<備份名稱> allset:/data/backups/<備份名稱>
docker compose run --rm allset allset restore <備份名稱> --force
# 把原本的加密金鑰放回去（見下）
docker compose up -d
```

### 金鑰的備份與還原

```bash
# 備份
docker compose exec allset cat /secrets/config-encryption-key
# 還原到新環境：在 .env 設定
CONFIG_ENCRYPTION_KEY=<原本的金鑰>
```

## 升級

1. 備份：`docker compose exec allset allset backup before-upgrade`
2. 取得新版程式碼（`on-premises` 分支）。分支如何跟進上游見 [UPSTREAM_SYNC.md](UPSTREAM_SYNC.md)。
3. 重建並啟動：

   ```bash
   git pull
   docker compose up -d --build
   ```

4. 確認：`docker compose ps` 顯示 `healthy`，`docker compose exec allset allset status` 沒有待套用的 migration。

升級時發生的事：資料與金鑰在 volume 內，不受映像檔更換影響。啟動時若有新的 migration，會先在
`backups/` 留下 `pre-migration-*.sqlite` 快照，再逐一套用；任何一個失敗就 rollback 並停止啟動，
資料庫維持在升級前的狀態。

想自己控制 migration 的時機：設定 `ALLSET_AUTO_MIGRATE=false`，升級後服務會拒絕啟動並提示，
此時執行 `docker compose run --rm allset allset migrate`。

只想更新 Chromium 與系統套件的安全修補（程式碼不變）：

```bash
docker compose build --pull --no-cache
docker compose up -d
```

## 版本回退

資料庫 migration 只會往前，沒有反向的 migration。回退到舊版程式碼時，資料庫也必須回到當時的狀態：

```bash
docker compose stop allset
git checkout <舊版的 commit>
docker compose build
docker compose run --rm allset allset restore <升級前的備份名稱>
docker compose up -d
```

若升級過程套用了 migration，`backups/` 內的 `pre-migration-<時間>.sqlite` 就是升級前的 `app.sqlite`。
它是單一檔案而不是完整的備份目錄，還原方式是停止服務後直接覆蓋：

```bash
docker compose run --rm allset sh -c 'cp /data/backups/pre-migration-<時間>.sqlite /data/app.sqlite && rm -f /data/app.sqlite-wal /data/app.sqlite-shm'
```

回退會遺失升級之後才寫入的資料（重新同步通常可以補回銀行端的資料；手動記錄的項目無法補回）。

## 從 Cloudflare 版搬遷

前提：你有原本部署的 D1 資料庫存取權，以及原本的加密金鑰。

1. 在原本的專案目錄匯出 D1：

   ```bash
   npx wrangler d1 export <資料庫名稱> --remote --output=allset-d1.sql
   ```

2. 在地端的**全新**環境匯入（資料庫必須是空的）：

   ```bash
   docker compose up -d && docker compose stop allset
   docker compose run --rm allset sh -c 'rm -f /data/app.sqlite /data/app.sqlite-wal /data/app.sqlite-shm'
   docker compose cp ./allset-d1.sql allset:/data/allset-d1.sql
   docker compose run --rm allset allset import-d1 /data/allset-d1.sql
   docker compose run --rm allset rm /data/allset-d1.sql
   ```

   第二行會刪除剛建立的空資料庫；請確定這是全新的環境。

3. 在 `.env` 提供原本的金鑰（二擇一）：

   ```ini
   CONFIG_ENCRYPTION_KEY=<原本的 CONFIG_ENCRYPTION_KEY>
   # 或者，原部署使用 CONFIG_ENCRYPTION_KEY=auto 時：
   GENERATED_CONFIG_ENCRYPTION_KEY=<原本的值>
   ```

   Cloudflare 的 secret 設定後無法再讀出。如果你當初沒有另外保存，金鑰等同遺失，
   請依 [SECURITY.md](SECURITY.md)「金鑰遺失」處理（資料保留，重新輸入各家銀行的帳密）。

4. `docker compose up -d`，再做首次設定（管理員帳號不在 D1 內，需要重新建立）。

匯入後，銀行看到的連線來源會從 Cloudflare 的機房變成你的網路，部分銀行可能要求重新驗證裝置或簡訊。

**驗證狀態：** 上面的步驟已在 Docker 內以**合成的** SQL 傾印檔完整操作過一次（匯入、沒有原金鑰時拒絕啟動、提供原金鑰後資料與連線設定可用），見 [TEST_REPORT.md](TEST_REPORT.md)。「真實的 `wrangler d1 export` 輸出檔」沒有實測過——開發過程沒有 Cloudflare 帳號。列為人工驗收項目。

如果提供的金鑰不是原本那一把，服務會拒絕啟動並說明原因，不會帶著錯誤的金鑰運作。

## 瀏覽器 sandbox

內建的 Chromium 以 sandbox 模式執行，依賴 `compose.yaml` 套用的 seccomp 設定。啟動後日誌會出現
`onprem_browser_ready`；隨時可以用 `docker compose exec allset allset browser-check` 重測。

如果日誌顯示 Chromium 無法啟動，且訊息提到 sandbox 或 namespace：

- 確認是以 `docker compose` 啟動（`docker run` 不會自動套用 seccomp 設定）。
- 部分發行版（Ubuntu 23.10 之後）以 AppArmor 限制非特權 user namespace。可以在主機上放寬這項限制，
  或在 `.env` 設定 `ALLSET_BROWSER_SANDBOX=false`。後者會降低隔離程度，請先閱讀
  [SECURITY.md](SECURITY.md)「瀏覽器隔離」。

不需要瀏覽器的資料來源（電子發票、集保、中國信託、王道、新光、兆豐、將來、聯邦）不受影響。

## 平台支援

| 平台                                             | 狀態                                                                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Docker Desktop for Windows（WSL2，x86-64）       | 已驗證：建置、啟動、全部驗證情境                                                                                                           |
| Linux x86-64（Docker Engine）                    | 映像檔本身是 Linux x86-64 並已在其中執行全部測試；但**原生 Linux 主機**（非 Docker Desktop 的 VM）尚未實測，seccomp／AppArmor 行為可能不同 |
| Linux ARM64                                      | 映像檔可建置並啟動（見 TEST_REPORT）；在模擬器下執行，未在實機驗證                                                                         |
| Docker Desktop for macOS（Apple Silicon／Intel） | 未驗證                                                                                                                                     |

## 疑難排解

| 現象                                                   | 處理                                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| 開啟網頁顯示 `This host name is not allowed`           | 你用的不是 `localhost`。把主機名稱或 IP 加到 `ALLSET_ALLOWED_HOSTS`                |
| 啟動失敗：找不到加密金鑰，或金鑰無法解開既有的連線設定 | 見 [SECURITY.md](SECURITY.md)「金鑰遺失」                                          |
| 登入一直失敗後被鎖定                                   | 等 15 分鐘，或 `allset admin passwd <帳號>` 重設密碼                               |
| 忘記管理員密碼                                         | `docker compose exec allset allset admin passwd <帳號>`                            |
| 寫入操作回 403 `Cross-site request rejected`           | 經由反向代理時，確認代理有保留 `Host` 標頭並設定 `ALLSET_PUBLIC_URL`               |
| 同步顯示瀏覽器忙碌                                     | 同時進行的瀏覽器同步已達上限，稍後會自動重試；可調高 `ALLSET_BROWSER_MAX_SESSIONS` |
| 同步顯示驗證碼辨識服務無法使用                         | AI 未啟用。到該資料來源的同步畫面手動輸入驗證碼，或設定 AI provider                |
| 容器不斷重啟                                           | `docker compose logs allset` 的最後幾行會說明原因                                  |
