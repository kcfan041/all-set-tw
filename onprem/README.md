# ALL SET 地端版（On-Premises / Docker）

在自己的電腦或家用伺服器上執行 [ALL SET](../README.md)，不需要 Cloudflare 帳號或任何雲端服務。

```bash
git clone https://github.com/kcfan041/all-set-tw.git
cd all-set-tw && git checkout on-premises
docker compose up -d
docker compose logs allset      # 取得首次設定權杖
# 開啟 http://localhost:8787/onprem/setup
```

這是 ALL SET 的第二種部署平台，不是重寫：上游的業務邏輯與 22 個資料來源連接器原封不動，
由一個 Node.js 主機程式以本機實作提供 Cloudflare 的各個 binding。原本的 Cloudflare 部署方式不受影響。

## 目前的狀態（請先讀這一段）

| 項目                                             | 狀態                                                    |
| ------------------------------------------------ | ------------------------------------------------------- |
| 建置、啟動、資料持久化、備份還原、登入與存取控制 | 已實作並驗證                                            |
| 資料庫、Queue、排程、瀏覽器、MCP                 | 已實作並以自動化測試驗證                                |
| MCP 的 OAuth 2.1 登入、登入雙重驗證（TOTP）      | 已實作並測試；尚未以真實 AI 用戶端與實體驗證器 App 驗證 |
| 上游的 1166 個後端測試跑在地端資料庫層上         | 全數通過                                                |
| **以真實銀行帳戶登入與同步**                     | **尚未驗證任何一家**                                    |
| AI 驗證碼辨識與交易分類                          | 已實作；未以真實模型驗證效果                            |
| Ubuntu 24.04 原生主機（Docker Engine）           | 已由 CI 驗證，含瀏覽器 sandbox                          |
| macOS、ARM64 實機、其他 Linux 發行版             | 尚未驗證                                                |

也就是說：平台層已經就緒，但「你的銀行在地端能不能同步」這件事，需要你用自己的帳戶實際試過才知道。
細節見 [相容性矩陣](docs/COMPATIBILITY_MATRIX.md)。

## 文件

| 文件                                                          | 內容                                                                                  |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [DEPLOYMENT.md](docs/DEPLOYMENT.md)                           | 安裝、首次設定、環境變數、AI、MCP、對外存取、備份還原、升級與回退、從 Cloudflare 搬遷 |
| [SECURITY.md](docs/SECURITY.md)                               | 威脅模型、身分驗證、金鑰管理、瀏覽器隔離、已知限制                                    |
| [COMPATIBILITY_MATRIX.md](docs/COMPATIBILITY_MATRIX.md)       | 各資料來源與功能的驗證狀態、人工驗收清單                                              |
| [TEST_REPORT.md](docs/TEST_REPORT.md)                         | Baseline、測試結果、驗證情境、資源量測                                                |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md)                       | 元件、請求流程、各 Adapter 的語意                                                     |
| [adr/0001](docs/adr/0001-node-host-with-platform-adapters.md) | 為什麼是 Node.js 主機 + 平台 Adapter                                                  |
| [DEPENDENCY_INVENTORY.md](docs/DEPENDENCY_INVENTORY.md)       | Cloudflare 依賴清單與移除報告                                                         |
| [EXTERNAL_DEPENDENCIES.md](docs/EXTERNAL_DEPENDENCIES.md)     | 服務會連到哪些外部主機                                                                |
| [UPSTREAM_SYNC.md](docs/UPSTREAM_SYNC.md)                     | 如何跟進上游更新                                                                      |
| [MIGRATION_PLAN.md](docs/MIGRATION_PLAN.md)                   | 階段、採用的替代方案、待辦與風險                                                      |
| [PROGRESS.md](docs/PROGRESS.md)                               | 開發紀錄；接手這個專案時先讀它                                                        |

## 開發

需要 Node.js 22.12 以上。`onprem/` 是獨立的 npm 專案，但會引用根目錄安裝的上游相依。

```bash
npm ci                         # 根目錄：上游的相依
cd onprem
npm ci --ignore-scripts        # 地端的相依
npm run typecheck
npm test                       # 地端 Runtime 的測試
npm run test:upstream-d1       # 上游全部後端測試，跑在地端的資料庫層上
npm run build                  # 產生 dist/server.mjs 與 dist/cli.mjs
```

本機直接執行（不經 Docker）：

```bash
npm run build -w @taiwan-fin-hub/web          # 在根目錄：建置前端
cd onprem && npm run build
ALLSET_DATA_DIR=./.local/data ALLSET_SECRETS_DIR=./.local/secrets \
ALLSET_MIGRATIONS_DIR=../apps/worker/migrations ALLSET_ASSETS_DIR=../apps/web/dist \
ALLSET_BROWSER_EXECUTABLE="$(command -v chromium || command -v google-chrome)" \
node dist/server.mjs
```

隔離的 Docker 開發環境（自己的 volume 與 port，不碰正式資料）：

```bash
docker compose -f compose.dev.yaml up -d --build     # http://localhost:18787
```

開發與測試只使用虛構資料。不要在開發環境輸入真實的銀行帳密。

## 授權

與上游相同，MIT License（見根目錄 [LICENSE](../LICENSE)，著作權屬於原作者）。
映像檔內的第三方授權聲明在 `/app/THIRD_PARTY_LICENSES.txt`。
`onprem/docker/seccomp-chromium.json` 衍生自 Moby 專案的預設 seccomp 設定（Apache-2.0）。
