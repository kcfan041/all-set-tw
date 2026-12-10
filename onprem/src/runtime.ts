// 地端 Runtime 的 Composition Root：把 Cloudflare bindings 的本機實作組成上游 Worker
// 需要的 Env，並把 Worker 的三個入口（fetch／scheduled／queue）接到 HTTP 伺服器、
// 本機排程器與持久化 Queue。上游的業務邏輯與銀行連接器原封不動。
import { detectLocalPeers } from "./platform/local-peers";
import { enforceUtcProcessTimezone } from "./platform/timezone";
import type Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import worker, {
  CryptoBrowserEgress,
  FubonEgress,
  MegabankEgress,
} from "../../apps/worker/src/index";
import { decryptJson } from "../../apps/worker/src/platform/crypto";
import type { Env, SyncQueueMessage } from "../../apps/worker/src/platform/env";
import { createAiBinding } from "./ai/binding";
import { AssertionAuthority } from "./auth/assertion";
import { OAuthStore } from "./auth/oauth-store";
import { AuthStore } from "./auth/store";
import { createSecretBox, TwoFactorStore } from "./auth/two-factor";
import {
  AUTO_BACKUP_PREFIX,
  createBackup,
  pruneAutomaticBackups,
} from "./backup";
import { LocalBrowserBinding } from "./browser/binding";
import { connectorList } from "../../shared/connector-catalog";
import type { Environment, OnPremConfig } from "./config";
import { LocalD1Database, openSqliteDatabase } from "./d1/database";
import { applyMigrations, pendingMigrations } from "./d1/migrations";
import { createHostHandler } from "./http/host";
import type { Redactor } from "./logging/redact";
import { createAssetsBinding } from "./platform/assets";
import { BackfillStore } from "./platform/backfill";
import {
  isBalanceHistoryConnector,
  rebuildDepositBalanceHistory,
} from "./platform/balance-history";
import { LocalDurableObjectNamespace } from "./platform/durable-objects";
import {
  getPlatformMeta,
  initializePlatformDatabase,
  setPlatformMeta,
} from "./platform/platform-db";
import { LocalScheduler } from "./platform/scheduler";
import { SqliteQueue } from "./queue/sqlite-queue";
import {
  resolveEncryptionKey,
  resolveVapidKeys,
  verifyEncryptionKey,
} from "./secrets";
import { SetupTokenManager } from "./setup-token";

type SqliteDatabase = Database.Database;

export const SYNC_QUEUE_NAME = "taiwan-fin-hub-sync";
export const SERVER_STATE_KEY = "server_state";

export class PendingMigrationsError extends Error {
  constructor(readonly pending: string[]) {
    super(
      `有 ${pending.length} 個尚未套用的資料庫 migration，且 ALLSET_AUTO_MIGRATE=false。請先執行 allset migrate。`,
    );
    this.name = "PendingMigrationsError";
  }
}

function log(event: Record<string, unknown>) {
  console.info(JSON.stringify(event));
}

/** 追蹤 ctx.waitUntil() 交出的背景工作，關機時等它們結束。 */
class BackgroundTasks {
  private readonly pending = new Set<Promise<unknown>>();

  track(promise: Promise<unknown>) {
    const tracked = Promise.resolve(promise)
      .catch((error: unknown) => {
        console.error("[onprem] background task failed:", error);
      })
      .finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
    return tracked;
  }

  context(): { ctx: ExecutionContext; settled: () => Promise<void> } {
    const own: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        own.push(this.track(promise));
      },
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;
    return {
      ctx,
      settled: async () => {
        // waitUntil 內可能再呼叫 waitUntil。
        for (let index = 0; index < own.length; index += 1) await own[index];
      },
    };
  }

  async drain(timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(this.pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
}

function localDateParts(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number(get("hour")),
  };
}

export type Runtime = Awaited<ReturnType<typeof createRuntime>>;

/**
 * 已設定、登入需要驗證碼、但目前沒有 AI 可以辨識的資料來源。
 * 這些來源的排程同步每次都會停在「需要使用者輸入驗證碼」。
 */
export function captchaConnectorsWithoutRecognition(
  db: SqliteDatabase,
  config: OnPremConfig,
): string[] {
  if (config.ai.provider !== "disabled" && config.ai.captchaEnabled) return [];
  try {
    const configured = new Set(
      (
        db.prepare("SELECT connector_id FROM connector_settings").all() as {
          connector_id: string;
        }[]
      ).map((row) => row.connector_id),
    );
    return connectorList
      .filter(
        (connector) =>
          configured.has(connector.id) &&
          connector.connectionMode.includes("captcha"),
      )
      .map((connector) => connector.id);
  } catch {
    return [];
  }
}

export async function createRuntime(
  config: OnPremConfig,
  options: {
    environment?: Environment;
    redactor?: Redactor;
    autoMigrate?: boolean;
    build?: Record<string, unknown>;
  } = {},
) {
  // 上游以 UTC 行程為前提；不論由誰建立 runtime 都先固定。
  enforceUtcProcessTimezone();
  const environment = options.environment ?? process.env;
  mkdirSync(config.dataDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(config.secretsDirectory, { recursive: true, mode: 0o700 });

  // ---- 資料庫 --------------------------------------------------------------
  const appSqlite: SqliteDatabase = openSqliteDatabase(config.appDatabaseFile);
  const platformSqlite: SqliteDatabase = openSqliteDatabase(
    config.platformDatabaseFile,
  );
  initializePlatformDatabase(platformSqlite);

  const closeDatabases = () => {
    for (const db of [appSqlite, platformSqlite]) {
      if (!db.open) continue;
      try {
        db.pragma("wal_checkpoint(TRUNCATE)");
      } catch {
        // 關閉前的 checkpoint 失敗不影響資料：WAL 下次開啟時會回放。
      }
      db.close();
    }
  };

  try {
    if (options.autoMigrate === false) {
      const pending = pendingMigrations(appSqlite, config.migrationsDirectory);
      if (pending.length > 0) throw new PendingMigrationsError(pending);
    } else {
      const result = applyMigrations(appSqlite, config.migrationsDirectory, {
        backupDirectory: config.backupDirectory,
        log: (message) => log({ event: "onprem_migration", message }),
      });
      if (result.applied.length > 0)
        log({
          event: "onprem_migrations_applied",
          count: result.applied.length,
          last: result.applied.at(-1),
        });
    }
  } catch (error) {
    closeDatabases();
    throw error;
  }

  // ---- 機密 ----------------------------------------------------------------
  let encryption: ReturnType<typeof resolveEncryptionKey>;
  let vapid: ReturnType<typeof resolveVapidKeys>;
  try {
    encryption = resolveEncryptionKey(
      environment,
      config.secretsDirectory,
      appSqlite,
    );
    await verifyEncryptionKey(
      appSqlite,
      encryption.key,
      environment,
      decryptJson,
    );
    vapid = resolveVapidKeys(environment, config.secretsDirectory);
  } catch (error) {
    closeDatabases();
    throw error;
  }
  options.redactor?.addSecret(encryption.key);
  options.redactor?.addSecret(vapid.privateKey);
  options.redactor?.addSecret(config.ai.apiKey);
  if (encryption.source === "generated")
    log({
      event: "onprem_encryption_key_generated",
      message:
        "已產生新的加密金鑰並寫入 secrets 目錄。請另外備份這個金鑰：遺失後無法解開已儲存的銀行憑證。",
    });

  // ---- bindings ------------------------------------------------------------
  const database = new LocalD1Database(appSqlite);
  const queue = new SqliteQueue<SyncQueueMessage>(
    platformSqlite,
    SYNC_QUEUE_NAME,
    { log },
  );
  const browser = config.browser.enabled
    ? new LocalBrowserBinding({
        executablePath: config.browser.executablePath,
        maxSessions: config.browser.maxSessions,
        sandbox: config.browser.sandbox,
        headless: config.browser.headless,
        proxyServer: config.browser.proxyServer,
        timezone: config.timezone,
        extraArgs: config.browser.extraArgs,
        log,
      })
    : undefined;
  const authority = new AssertionAuthority();
  const auth = new AuthStore(platformSqlite);
  const oauthStore = new OAuthStore(platformSqlite);
  const twoFactor = new TwoFactorStore(
    platformSqlite,
    createSecretBox(encryption.key),
  );
  const setupToken = new SetupTokenManager(
    platformSqlite,
    config.secretsDirectory,
  );

  const env = {
    DB: database.asBinding(),
    SYNC_QUEUE: queue.asBinding(),
    ASSETS: createAssetsBinding(config.assetsDirectory),
    BROWSER: browser?.asBinding(),
    AI: createAiBinding(config.ai),
    CONFIG_ENCRYPTION_KEY: encryption.key,
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: config.vapidSubject,
    DEMO_MODE: config.demoMode ? "true" : undefined,
    ONPREM_AUTH: authority.verifier(),
    ONPREM_BACKFILL: new BackfillStore(
      platformSqlite,
      log,
      async (connectorId) => {
        if (!isBalanceHistoryConnector(connectorId)) return;
        const result = await rebuildDepositBalanceHistory(
          appSqlite,
          database.asBinding(),
          connectorId,
        );
        log({
          event: "onprem_balance_history_rebuilt",
          connectorId,
          ...result,
        });
      },
    ).binding(),
  } as unknown as Env;

  const megabankEgress = new LocalDurableObjectNamespace(
    platformSqlite,
    "MEGABANK_EGRESS",
    MegabankEgress as never,
    () => env,
  );
  const fubonEgress = new LocalDurableObjectNamespace(
    platformSqlite,
    "FUBON_EGRESS",
    FubonEgress as never,
    () => env,
  );
  const cryptoBrowserEgress = new LocalDurableObjectNamespace(
    platformSqlite,
    "CRYPTO_BROWSER_EGRESS",
    CryptoBrowserEgress as never,
    () => env,
  );
  env.MEGABANK_EGRESS = megabankEgress.asBinding();
  env.FUBON_EGRESS = fubonEgress.asBinding();
  env.CRYPTO_BROWSER_EGRESS = cryptoBrowserEgress.asBinding();

  // ---- Worker 入口 ---------------------------------------------------------
  const background = new BackgroundTasks();

  const forward = async (request: Request) => {
    const { ctx } = background.context();
    return worker.fetch(request, env, ctx);
  };

  const runScheduled = async (scheduledTime: number) => {
    const { ctx, settled } = background.context();
    const controller = {
      cron: `*/${config.scheduler.intervalMinutes} * * * *`,
      scheduledTime,
      noRetry() {},
    } as ScheduledController;
    await worker.scheduled(controller, env, ctx);
    await settled();
  };

  const consumeQueue = async (batch: MessageBatch<SyncQueueMessage>) => {
    const { ctx, settled } = background.context();
    await (
      worker.queue as (
        batch: MessageBatch<SyncQueueMessage>,
        env: Env,
        ctx: ExecutionContext,
      ) => Promise<void>
    )(batch, env, ctx);
    await settled();
  };

  const runBackup = (label: string) =>
    createBackup({
      appDb: appSqlite,
      platformDb: platformSqlite,
      backupDirectory: config.backupDirectory,
      label,
      build: options.build,
    });

  const runDailyBackup = async () => {
    const { date, hour } = localDateParts(new Date(), config.timezone);
    if (hour < config.backup.hour) return;
    if (getPlatformMeta(platformSqlite, "last_auto_backup_date") === date)
      return;
    const backup = runBackup(`${AUTO_BACKUP_PREFIX}daily`);
    setPlatformMeta(platformSqlite, "last_auto_backup_date", date);
    const removed = pruneAutomaticBackups(
      config.backupDirectory,
      config.backup.retentionDays,
    );
    log({
      event: "onprem_backup_created",
      name: backup.name,
      pruned: removed.length,
    });
  };

  // ---- 首次設定 ------------------------------------------------------------
  /** 還沒有管理員時核發設定權杖；呼叫端負責把它顯示給操作者。 */
  const issueSetupTokenIfNeeded = () => {
    if (auth.hasUsers()) {
      setupToken.clear();
      return undefined;
    }
    return setupToken.issue();
  };

  let queueStarted = false;
  let healthy = true;
  let reportedQueueStall = false;

  const handler = createHostHandler({
    auth,
    authority,
    forward,
    verifySetupToken: (token) => !auth.hasUsers() && setupToken.verify(token),
    onSetupComplete: () => setupToken.clear(),
    health: () => {
      try {
        appSqlite.prepare("SELECT 1").get();
        platformSqlite.prepare("SELECT 1").get();
        if (!healthy) return { ok: false };
        const consumer = queueStarted
          ? queue.consumerHealth()
          : { ok: true as const };
        if (!consumer.ok && !reportedQueueStall) {
          reportedQueueStall = true;
          log({ event: "onprem_queue_unhealthy", reason: consumer.reason });
        }
        if (consumer.ok) reportedQueueStall = false;
        return { ok: consumer.ok };
      } catch {
        return { ok: false };
      }
    },
    allowedHosts: config.allowedHosts,
    trustProxy: config.trustProxy,
    publicUrl: config.publicUrl,
    sessionTtlMs: config.sessionTtlMs,
    mcpEnabled: config.mcpEnabled && !config.demoMode,
    oauth: config.mcpOAuthEnabled ? oauthStore : undefined,
    mcpRemoteEnabled: config.mcpRemoteEnabled,
    mcpLocalPeers: detectLocalPeers(config.mcpLocalPeers),
    twoFactor,
    log,
  });

  const scheduler = new LocalScheduler(platformSqlite, { log });

  return {
    config,
    env,
    handler,
    auth,
    oauthStore,
    twoFactor,
    queue,
    scheduler,
    browser,
    appSqlite,
    platformSqlite,
    encryptionKeySource: encryption.source,
    issueSetupTokenIfNeeded,
    runScheduled,
    runBackup,

    /** 啟動背景工作：Queue consumer 與排程。HTTP 伺服器由 main.ts 另外啟動。 */
    startBackground() {
      setPlatformMeta(platformSqlite, SERVER_STATE_KEY, "running");
      scheduler.markInterruptedRuns();
      queue.start(consumeQueue);
      queueStarted = true;
      const manualOnly = captchaConnectorsWithoutRecognition(appSqlite, config);
      if (manualOnly.length > 0)
        log({
          event: "onprem_captcha_manual_only",
          connectors: manualOnly,
          message:
            "這些資料來源登入時需要驗證碼，但目前沒有啟用 AI 辨識：排程同步無法自動完成，只能在網頁上手動同步並輸入驗證碼。要自動同步請設定 AI_PROVIDER（見 .env.example）。",
        });
      if (config.scheduler.enabled && !config.demoMode) {
        scheduler.register({
          name: "sync",
          intervalMinutes: config.scheduler.intervalMinutes,
          // 重啟後盡快復原被中斷的同步並處理到期排程。
          runOnStartDelayMs: 15_000,
          run: runScheduled,
        });
      }
      if (config.backup.enabled) {
        scheduler.register({
          name: "backup",
          intervalMinutes: 60,
          runOnStartDelayMs: 60_000,
          run: runDailyBackup,
        });
      }
      // CLI 的 restore／import-d1 以這個心跳判斷服務是否仍在執行。
      scheduler.register({
        name: "heartbeat",
        intervalMinutes: 1,
        runOnStartDelayMs: 0,
        run: async () => {},
      });
      scheduler.register({
        name: "session-cleanup",
        intervalMinutes: 60,
        run: async () => {
          auth.deleteExpiredSessions();
          oauthStore.deleteExpired();
        },
      });
    },

    async stop() {
      healthy = false;
      await scheduler.stop(Math.min(10_000, config.shutdownGraceMs));
      if (queueStarted) await queue.stop(config.shutdownGraceMs);
      await background.drain(5_000);
      megabankEgress.dispose();
      fubonEgress.dispose();
      cryptoBrowserEgress.dispose();
      await browser?.dispose();
      // 正常關機的標記：讓 restore／import-d1 不必等心跳過期。
      if (queueStarted && platformSqlite.open)
        setPlatformMeta(platformSqlite, SERVER_STATE_KEY, "stopped");
      closeDatabases();
    },
  };
}
