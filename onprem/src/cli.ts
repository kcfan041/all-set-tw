// 地端管理 CLI。容器內以 `allset <指令>` 執行，例如：
//   docker compose exec allset allset status
// 直接操作資料庫的指令（restore、import-d1）必須在服務停止時執行。
import Database from "better-sqlite3";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { OAuthStore } from "./auth/oauth-store";
import {
  AuthStore,
  parseScopes,
  USERNAME_PATTERN,
  validatePassword,
} from "./auth/store";
import {
  createBackup,
  listBackups,
  restoreBackup,
  verifyBackup,
} from "./backup";
import { LocalBrowserBinding } from "./browser/binding";
import { loadConfig, type OnPremConfig } from "./config";
import { LocalD1Database, openSqliteDatabase } from "./d1/database";
import {
  appliedMigrations,
  applyMigrations,
  pendingMigrations,
} from "./d1/migrations";
import { Redactor } from "./logging/redact";
import {
  BACKFILL_CONNECTORS,
  BackfillStore,
  isBackfillConnector,
  isValidBackfillFrom,
} from "./platform/backfill";
import {
  BALANCE_HISTORY_CONNECTORS,
  isBalanceHistoryConnector,
  rebuildDepositBalanceHistory,
} from "./platform/balance-history";
import { enforceUtcProcessTimezone } from "./platform/timezone";
import {
  getPlatformMeta,
  initializePlatformDatabase,
} from "./platform/platform-db";
import { hasEncryptedData } from "./secrets";
import { SetupTokenManager } from "./setup-token";

const USAGE = `ALL SET 地端管理工具

用法：allset <指令> [參數]

  status                          顯示資料庫、migration、Queue 與排程狀態
  healthcheck                     檢查服務是否正常（供容器 HEALTHCHECK 使用）
  browser-check [--hold 秒]       實際啟動一次 Chromium，確認 sandbox 與相依套件正常

  admin create <帳號>             建立管理員（密碼由標準輸入讀取）
  admin passwd <帳號>             重設管理員密碼、登出所有瀏覽器並撤銷權杖與授權
  admin disable-2fa <帳號>        停用雙重驗證（遺失驗證器與備援碼時的救援方式）
  setup-token                     重新產生首次設定權杖（尚未建立管理員時）

  token create <名稱> [--scope sync,write] [--days 90]
  token list
  token revoke <id>

  backup [標籤]                   建立備份（服務執行中也可以）
  backup list
  backup verify <備份名稱>
  restore <備份名稱>              還原備份（必須先停止服務）

  backfill request <來源> [--from YYYY-MM-DD]
                                  下一次手動同步改抓近 1 年；加 --from 再往前補到該日（目前只有 cathaybk）
  backfill balances <來源>        用已同步交易的餘額，把存款的淨值走勢往回延伸（目前只有 cathaybk）
  backfill status
  backfill cancel <來源>

  migrate                         套用尚未執行的資料庫 migration
  migrate status
  import-d1 <dump.sql>            匯入 wrangler d1 export 的資料（必須先停止服務）

  redact                          從標準輸入讀取日誌，遮蔽敏感資訊後輸出
`;

class CliError extends Error {}

function fail(message: string): never {
  throw new CliError(message);
}

function option(args: string[], name: string) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined) fail(`--${name} 需要一個值。`);
  args.splice(index, 2);
  return value;
}

function flag(args: string[], name: string) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return false;
  args.splice(index, 1);
  return true;
}

async function readPassword(prompt: string) {
  if (!process.stdin.isTTY) {
    // 非互動：整個標準輸入的第一行就是密碼（例如 echo "$PW" | allset admin create x）。
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8").split(/\r?\n/)[0] ?? "";
  }
  process.stderr.write(prompt);
  const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = createInterface({
    input: process.stdin,
    output: muted,
    terminal: true,
  });
  try {
    return await new Promise<string>((resolve) =>
      reader.question("", (answer) => resolve(answer)),
    );
  } finally {
    reader.close();
    process.stderr.write("\n");
  }
}

async function newPassword() {
  const password = await readPassword("新密碼：");
  const problem = validatePassword(password);
  if (problem) fail(problem);
  if (process.stdin.isTTY) {
    const confirmation = await readPassword("再次輸入新密碼：");
    if (confirmation !== password) fail("兩次輸入的密碼不一致。");
  }
  return password;
}

function openPlatform(config: OnPremConfig) {
  mkdirSync(config.dataDirectory, { recursive: true, mode: 0o700 });
  const db = openSqliteDatabase(config.platformDatabaseFile);
  initializePlatformDatabase(db);
  return db;
}

function openApp(config: OnPremConfig) {
  mkdirSync(config.dataDirectory, { recursive: true, mode: 0o700 });
  return openSqliteDatabase(config.appDatabaseFile);
}

/**
 * 判斷服務是否仍在執行：正常關機會留下 stopped 標記；沒有標記時（例如被強制終止）
 * 以最近一次心跳的時間判斷。
 */
function ensureServerStopped(config: OnPremConfig, force: boolean) {
  if (force || !existsSync(config.platformDatabaseFile)) return;
  const db = new Database(config.platformDatabaseFile, { readonly: true });
  try {
    if (getPlatformMeta(db, "server_state") === "stopped") return;
    const row = db
      .prepare(
        "SELECT MAX(started_at) AS at FROM scheduler_runs WHERE task = 'heartbeat'",
      )
      .get() as { at: number | null } | undefined;
    if (row?.at && Date.now() - row.at < 3 * 60_000)
      fail(
        "服務似乎仍在執行。請先執行 docker compose stop allset，再重試；確定服務已停止時可加上 --force。",
      );
  } catch (error) {
    if (error instanceof CliError) throw error;
  } finally {
    db.close();
  }
}

function formatTime(value: number | null | undefined) {
  return value ? new Date(value).toISOString() : "—";
}

async function run(args: string[]) {
  process.umask(0o077);
  const [command, ...rest] = args;
  if (!command || command === "help" || command === "--help") {
    process.stdout.write(USAGE);
    return;
  }

  if (command === "redact") {
    const redactor = new Redactor();
    const lines = createInterface({ input: process.stdin });
    for await (const line of lines)
      process.stdout.write(`${redactor.redact(line)}\n`);
    return;
  }

  const bundleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const config = loadConfig(process.env, { bundleDirectory });
  enforceUtcProcessTimezone();

  if (command === "healthcheck") {
    const response = await fetch(
      `http://127.0.0.1:${config.port}/onprem/health`,
      { signal: AbortSignal.timeout(5_000) },
    );
    if (!response.ok) fail(`healthcheck failed: HTTP ${response.status}`);
    return;
  }

  if (command === "browser-check") {
    const browser = new LocalBrowserBinding({
      executablePath: config.browser.executablePath,
      maxSessions: 1,
      sandbox: config.browser.sandbox,
      headless: true,
      proxyServer: config.browser.proxyServer,
      timezone: config.timezone,
      extraArgs: config.browser.extraArgs,
    });
    const hold = Number(option(rest, "hold") ?? "0");
    const result = await browser.selfTest(
      Number.isFinite(hold) && hold > 0 ? Math.min(hold, 540) * 1000 : 0,
    );
    await browser.dispose();
    if (!result.ok) fail(`瀏覽器無法啟動：${result.error}`);
    process.stdout.write(
      `瀏覽器可以正常啟動（sandbox：${config.browser.sandbox ? "啟用" : "停用"}）。\n`,
    );
    return;
  }

  if (command === "status") {
    const app = openApp(config);
    const platform = openPlatform(config);
    try {
      const applied = appliedMigrations(app);
      const pending = pendingMigrations(app, config.migrationsDirectory);
      const queue = platform
        .prepare(
          "SELECT COUNT(*) AS pending, MIN(visible_at) AS next FROM queue_messages",
        )
        .get() as { pending: number; next: number | null };
      const dead = platform
        .prepare("SELECT COUNT(*) AS count FROM queue_dead_letters")
        .get() as { count: number };
      const lastSync = platform
        .prepare(
          "SELECT started_at, status FROM scheduler_runs WHERE task = 'sync' ORDER BY id DESC LIMIT 1",
        )
        .get() as { started_at: number; status: string } | undefined;
      const auth = new AuthStore(platform);
      process.stdout.write(
        `${JSON.stringify(
          {
            dataDirectory: config.dataDirectory,
            migrations: {
              applied: applied.length,
              last: applied.at(-1) ?? null,
              pending,
            },
            administrators: auth.listUsers().map((user) => user.username),
            apiTokens: auth
              .listApiTokens()
              .filter((token) => token.revokedAt === null).length,
            encryptedConnectorSettings: hasEncryptedData(app),
            queue: {
              pending: queue.pending,
              nextVisibleAt: formatTime(queue.next),
              deadLetters: dead.count,
            },
            scheduler: lastSync
              ? {
                  lastRun: formatTime(lastSync.started_at),
                  status: lastSync.status,
                }
              : null,
            lastAutomaticBackup:
              getPlatformMeta(platform, "last_auto_backup_date") ?? null,
            backups: listBackups(config.backupDirectory).length,
          },
          null,
          2,
        )}\n`,
      );
    } finally {
      app.close();
      platform.close();
    }
    return;
  }

  if (command === "admin") {
    const [action, username] = rest;
    if (!username || !USERNAME_PATTERN.test(username))
      fail("請提供合法的帳號（3 到 64 個字元：英數字與 . _ @ -）。");
    const platform = openPlatform(config);
    try {
      const auth = new AuthStore(platform);
      if (action === "create") {
        if (auth.findUser(username)) fail(`帳號已存在：${username}`);
        auth.createUser(username, await newPassword());
        new SetupTokenManager(platform, config.secretsDirectory).clear();
        process.stdout.write(`已建立管理員：${username}\n`);
      } else if (action === "passwd") {
        const user = auth.findUser(username) ?? fail(`找不到帳號：${username}`);
        auth.setPassword(user.id, await newPassword());
        for (const subject of [`user:${username.toLowerCase()}`])
          auth.clearLoginFailures(subject);
        // 重設密碼通常是因為密碼遺失或外洩；先前發出的長期憑證一併作廢。
        const tokens = auth.revokeAllApiTokens(user.id);
        const grants = new OAuthStore(platform).revokeAllUserGrants(user.id);
        process.stdout.write(
          `已重設密碼並登出所有瀏覽器：${username}\n已撤銷 ${tokens} 組存取權杖與 ${grants} 個應用程式授權。\n`,
        );
      } else if (action === "disable-2fa") {
        const user = auth.findUser(username) ?? fail(`找不到帳號：${username}`);
        // 只刪除資料列，不需要解開密鑰；手機遺失或加密金鑰換過時都能用。
        const removed = platform.transaction(() => {
          platform
            .prepare("DELETE FROM auth_backup_codes WHERE user_id = ?")
            .run(user.id);
          return platform
            .prepare("DELETE FROM auth_totp WHERE user_id = ?")
            .run(user.id).changes;
        })();
        process.stdout.write(
          removed > 0
            ? `已停用 ${username} 的雙重驗證。登入後可以在帳號頁重新設定。\n`
            : `${username} 沒有啟用雙重驗證。\n`,
        );
      } else fail("用法：allset admin create|passwd|disable-2fa <帳號>");
    } finally {
      platform.close();
    }
    return;
  }

  if (command === "setup-token") {
    const platform = openPlatform(config);
    try {
      if (new AuthStore(platform).hasUsers())
        fail("已經有管理員帳號。忘記密碼請使用 allset admin passwd <帳號>。");
      const token = new SetupTokenManager(
        platform,
        config.secretsDirectory,
      ).issue();
      process.stdout.write(`設定權杖：${token}\n`);
    } finally {
      platform.close();
    }
    return;
  }

  if (command === "token") {
    const [action, ...parameters] = rest;
    const platform = openPlatform(config);
    try {
      const auth = new AuthStore(platform);
      if (action === "create") {
        const scopes = parseScopes(option(parameters, "scope") ?? "");
        const days = Number(option(parameters, "days") ?? "90");
        const owner = option(parameters, "user");
        const name = parameters[0] ?? fail("請提供權杖名稱。");
        const users = auth.listUsers();
        const user =
          (owner ? auth.findUser(owner) : users[0]) ??
          fail("找不到管理員帳號，請先完成首次設定。");
        const created = auth.createApiToken(
          user.id,
          name,
          scopes,
          Number.isFinite(days) && days > 0
            ? Date.now() + days * 86_400_000
            : null,
        );
        process.stdout.write(
          `權杖（只顯示這一次）：${created.token}\nid：${created.id}\n權限：${["read", ...scopes].join(", ")}\n`,
        );
      } else if (action === "list") {
        for (const token of auth.listApiTokens())
          process.stdout.write(
            `${token.id}  ${token.prefix}…  [${token.scopes.join(",")}]  ${token.name}  建立 ${formatTime(token.createdAt)}  上次使用 ${formatTime(token.lastUsedAt)}  到期 ${formatTime(token.expiresAt)}${token.revokedAt ? "  （已撤銷）" : ""}\n`,
          );
      } else if (action === "revoke") {
        const id = parameters[0] ?? fail("請提供權杖 id。");
        if (!auth.revokeApiToken(id)) fail(`找不到可撤銷的權杖：${id}`);
        process.stdout.write("權杖已撤銷。\n");
      } else fail("用法：allset token create|list|revoke");
    } finally {
      platform.close();
    }
    return;
  }

  if (command === "backfill") {
    const historyFrom = option(rest, "from");
    const [action, connectorId] = rest;
    if (historyFrom !== undefined && !isValidBackfillFrom(historyFrom))
      fail("--from 必須是 2000-01-01 之後、不晚於今天的日期（YYYY-MM-DD）。");
    if (action === "balances") {
      if (!connectorId || !isBalanceHistoryConnector(connectorId))
        fail(`目前支援的來源：${BALANCE_HISTORY_CONNECTORS.join("、")}`);
      const app = openApp(config);
      try {
        const result = await rebuildDepositBalanceHistory(
          app,
          new LocalD1Database(app).asBinding(),
          connectorId,
        );
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } finally {
        app.close();
      }
      return;
    }
    const platform = openPlatform(config);
    try {
      const store = new BackfillStore(platform);
      if (action === "status") {
        process.stdout.write(`${JSON.stringify(store.status(), null, 2)}\n`);
      } else if (action === "request" || action === "cancel") {
        if (!connectorId || !isBackfillConnector(connectorId))
          fail(
            `目前支援回補的來源：${Object.keys(BACKFILL_CONNECTORS).join("、")}`,
          );
        if (action === "cancel") {
          process.stdout.write(
            store.cancel(connectorId)
              ? "已取消回補請求。\n"
              : "沒有待處理的回補請求。\n",
          );
        } else {
          store.request(connectorId, { historyFrom });
          process.stdout.write(
            `已登記：${BACKFILL_CONNECTORS[connectorId].label}${historyFrom ? `，並往前補到 ${historyFrom}` : ""}。\n` +
              "請到網頁對這個來源按一次手動同步；資料寫入後請求會自動結案，排程同步不受影響。\n" +
              "同步完成後以 allset backfill status 確認筆數與最早日期。\n",
          );
        }
      } else fail("用法：allset backfill request|status|cancel|balances");
    } finally {
      platform.close();
    }
    return;
  }

  if (command === "backup") {
    const [action, parameter] = rest;
    if (action === "list") {
      for (const { name, manifest } of listBackups(config.backupDirectory))
        process.stdout.write(
          `${name}  ${manifest.createdAt}  migration=${manifest.lastMigration ?? "—"}  ${manifest.files
            .map((file) => `${file.name}:${file.bytes}`)
            .join(" ")}\n`,
        );
      return;
    }
    if (action === "verify") {
      const name = parameter ?? fail("請提供備份名稱。");
      const manifest = verifyBackup(path.join(config.backupDirectory, name));
      process.stdout.write(
        `備份完整：${name}（${manifest.createdAt}，migration ${manifest.lastMigration ?? "—"}）\n`,
      );
      return;
    }
    const app = openApp(config);
    const platform = openPlatform(config);
    try {
      const backup = createBackup({
        appDb: app,
        platformDb: platform,
        backupDirectory: config.backupDirectory,
        label: action ?? "manual",
      });
      process.stdout.write(
        `已建立備份：${backup.directory}\n注意：備份不包含加密金鑰，請另外保管 secrets 目錄。\n`,
      );
    } finally {
      app.close();
      platform.close();
    }
    return;
  }

  if (command === "restore") {
    const force = flag(rest, "force");
    const name = rest[0] ?? fail("請提供備份名稱（allset backup list）。");
    ensureServerStopped(config, force);
    const result = restoreBackup({
      backupName: name,
      backupDirectory: config.backupDirectory,
      dataDirectory: config.dataDirectory,
    });
    process.stdout.write(
      `已還原備份 ${name}（${result.manifest.createdAt}）。\n原本的資料庫已移到：${result.replaced}\n請重新啟動服務；較新的 migration 會在啟動時自動套用。\n`,
    );
    return;
  }

  if (command === "migrate") {
    const app = openApp(config);
    try {
      if (rest[0] === "status") {
        const pending = pendingMigrations(app, config.migrationsDirectory);
        process.stdout.write(
          `已套用 ${appliedMigrations(app).length} 個；待套用 ${pending.length} 個${pending.length ? `：\n${pending.join("\n")}` : ""}\n`,
        );
        return;
      }
      const result = applyMigrations(app, config.migrationsDirectory, {
        backupDirectory: config.backupDirectory,
        log: (message) => process.stdout.write(`${message}\n`),
      });
      process.stdout.write(
        `完成，共套用 ${result.applied.length} 個 migration。\n`,
      );
    } finally {
      app.close();
    }
    return;
  }

  if (command === "import-d1") {
    const force = flag(rest, "force");
    const file = rest[0] ?? fail("請提供 wrangler d1 export 產生的 .sql 檔。");
    if (!existsSync(file)) fail(`找不到檔案：${file}`);
    ensureServerStopped(config, force);
    const app = openApp(config);
    try {
      const tables = app
        .prepare(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        )
        .get() as { count: number };
      if (tables.count > 0)
        fail(
          "目標資料庫不是空的。匯入只能在全新的資料目錄進行：請先備份並移走現有的 app.sqlite。",
        );
      // 匯出檔本身帶有 PRAGMA defer_foreign_keys；整份在單一交易內執行，失敗即還原。
      app.exec("BEGIN IMMEDIATE");
      try {
        app.exec(readFileSync(file, "utf8"));
        app.exec("COMMIT");
      } catch (error) {
        if (app.inTransaction) app.exec("ROLLBACK");
        throw error;
      }
      const violations = app.pragma("foreign_key_check") as unknown[];
      if (violations.length > 0)
        process.stderr.write(
          `警告：匯入後有 ${violations.length} 筆外鍵不一致，請確認匯出檔完整。\n`,
        );
      const result = applyMigrations(app, config.migrationsDirectory, {
        log: (message) => process.stdout.write(`${message}\n`),
      });
      process.stdout.write(
        `匯入完成；另外套用了 ${result.applied.length} 個較新的 migration。\n` +
          (hasEncryptedData(app)
            ? "資料內含加密的連線設定：啟動前請以 CONFIG_ENCRYPTION_KEY（或原部署的 GENERATED_CONFIG_ENCRYPTION_KEY）提供原本的金鑰。\n"
            : ""),
      );
    } finally {
      app.close();
    }
    return;
  }

  process.stderr.write(USAGE);
  fail(`未知的指令：${command}`);
}

run(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
