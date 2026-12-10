// Cloudflare Queues 的本機實作：訊息保存在 SQLite，程序重啟後不會遺失。
//
// 對應 wrangler.app.toml 的 consumer 設定：max_batch_size = 1、max_concurrency = 1，
// 也就是一次只處理一則訊息。上游的同步流程依賴這個順序性（一次只登入一家銀行）。
//
// 傳遞語意與 Cloudflare Queues 相同，為 at-least-once：
// - handler 正常結束且未呼叫 retry() → ack（刪除）。
// - handler 丟出例外，或呼叫 retry() → 延後重送；超過 maxRetries 進 dead letter。
// - 處理中程序被終止 → 訊息保留，下次啟動時釋放租約並重新投遞（attempts 已 +1）。
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";

type SqliteDatabase = Database.Database;

export type QueueHandler<Body> = (batch: MessageBatch<Body>) => Promise<void>;

export type QueueConsumerOptions = {
  /** 第一次投遞之後最多再重試幾次（Cloudflare 預設 3）。 */
  maxRetries?: number;
  /** handler 沒指定 delaySeconds 時的重試延遲。 */
  retryDelaySeconds?: (attempts: number) => number;
  /** 單則訊息的處理上限；超過視為失敗並繼續下一則，避免整個 Queue 卡死。 */
  invocationTimeoutMs?: number;
  /** 沒有訊息時的最長輪詢間隔。 */
  idlePollMs?: number;
  /** 迴圈遇到錯誤後第一次重試前的等待；之後倍增，上限 30 秒。 */
  errorBackoffMs?: number;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
};

type MessageRow = {
  id: string;
  body: string;
  created_at: number;
  attempts: number;
};

const MAX_BACKOFF_MS = 30_000;
/** 連續失敗這麼多次（約一分鐘）就視為停滯。 */
const STALLED_AFTER_FAILURES = 6;
/** 閒置時每 idlePollMs 會醒來一次；超過這個時間沒有動靜代表迴圈卡住。 */
const STALLED_AFTER_MS = 120_000;
const LEASE_MS = 5 * 60 * 1000;
const LEASE_RENEW_MS = 60 * 1000;
const DEFAULT_INVOCATION_TIMEOUT_MS = 30 * 60 * 1000;

function defaultRetryDelaySeconds(attempts: number) {
  return Math.min(5 * 2 ** Math.max(0, attempts - 1), 300);
}

export class SqliteQueue<Body> {
  private readonly now: () => number;
  private wake: (() => void) | undefined;
  private running = false;
  private stopping = false;
  private loop: Promise<void> | undefined;
  private inFlight: { id: string } | undefined;
  private lastLoopAt = Date.now();
  private consecutiveFailures = 0;
  private crashed = false;

  constructor(
    private readonly db: SqliteDatabase,
    readonly name: string,
    private readonly options: QueueConsumerOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  // ---- producer（等同 env.SYNC_QUEUE）------------------------------------

  async send(body: Body, options?: QueueSendOptions): Promise<void> {
    this.insert(body, options?.delaySeconds ?? 0);
    this.wake?.();
  }

  async sendBatch(
    messages: Iterable<MessageSendRequest<Body>>,
    options?: QueueSendBatchOptions,
  ): Promise<void> {
    const insertAll = this.db.transaction(() => {
      for (const message of messages)
        this.insert(
          message.body,
          message.delaySeconds ?? options?.delaySeconds ?? 0,
        );
    });
    insertAll();
    this.wake?.();
  }

  asBinding(): Queue<Body> {
    return {
      send: (body: Body, options?: QueueSendOptions) =>
        this.send(body, options),
      sendBatch: (
        messages: Iterable<MessageSendRequest<Body>>,
        options?: QueueSendBatchOptions,
      ) => this.sendBatch(messages, options),
    } as unknown as Queue<Body>;
  }

  private insert(body: Body, delaySeconds: number) {
    const now = this.now();
    this.db
      .prepare(
        "INSERT INTO queue_messages (id, queue, body, created_at, visible_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        randomUUID(),
        this.name,
        JSON.stringify(body),
        now,
        now + Math.max(0, delaySeconds) * 1000,
      );
  }

  // ---- 狀態查詢 ------------------------------------------------------------

  stats() {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS pending,
                SUM(CASE WHEN leased_until IS NOT NULL THEN 1 ELSE 0 END) AS leased,
                MIN(visible_at) AS next_visible_at
         FROM queue_messages WHERE queue = ?`,
      )
      .get(this.name) as {
      pending: number;
      leased: number | null;
      next_visible_at: number | null;
    };
    const dead = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM queue_dead_letters WHERE queue = ?",
      )
      .get(this.name) as { count: number };
    return {
      pending: row.pending,
      leased: row.leased ?? 0,
      nextVisibleAt: row.next_visible_at,
      deadLetters: dead.count,
    };
  }

  // ---- consumer ------------------------------------------------------------

  /** 釋放上一個程序留下的租約：那些訊息的 handler 已不存在，必須重新投遞。 */
  recoverAbandonedLeases() {
    const result = this.db
      .prepare(
        "UPDATE queue_messages SET leased_until = NULL WHERE queue = ? AND leased_until IS NOT NULL",
      )
      .run(this.name);
    if (result.changes > 0)
      this.options.log?.({
        event: "queue_leases_recovered",
        queue: this.name,
        messages: result.changes,
      });
    return result.changes;
  }

  start(handler: QueueHandler<Body>) {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.recoverAbandonedLeases();
    this.crashed = false;
    this.consecutiveFailures = 0;
    this.loop = this.consume(handler).catch((error: unknown) => {
      // consume 自己會攔下錯誤；走到這裡代表有沒預期到的情況，交給健康檢查回報。
      this.crashed = !this.stopping;
      this.options.log?.({
        event: "queue_loop_crashed",
        queue: this.name,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /** 停止領取新訊息，並等待處理中的訊息結束（最多 graceMs）。 */
  async stop(graceMs = 30_000) {
    if (!this.running) return;
    this.stopping = true;
    this.wake?.();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.loop,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    // 寬限期內沒做完：釋放租約，下次啟動時重新投遞。
    if (this.inFlight) {
      this.db
        .prepare(
          "UPDATE queue_messages SET leased_until = NULL, visible_at = ? WHERE id = ?",
        )
        .run(this.now(), this.inFlight.id);
      this.options.log?.({
        event: "queue_message_abandoned_on_shutdown",
        queue: this.name,
        messageId: this.inFlight.id,
      });
    }
    this.running = false;
  }

  private claim(): MessageRow | undefined {
    const now = this.now();
    const claimNext = this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT id, body, created_at, attempts FROM queue_messages
           WHERE queue = ? AND visible_at <= ?
             AND (leased_until IS NULL OR leased_until <= ?)
           ORDER BY visible_at, created_at LIMIT 1`,
        )
        .get(this.name, now, now) as MessageRow | undefined;
      if (!row) return undefined;
      this.db
        .prepare(
          "UPDATE queue_messages SET attempts = attempts + 1, leased_until = ? WHERE id = ?",
        )
        .run(now + LEASE_MS, row.id);
      return { ...row, attempts: row.attempts + 1 };
    });
    return claimNext.immediate();
  }

  private async consume(handler: QueueHandler<Body>) {
    while (!this.stopping) {
      this.lastLoopAt = Date.now();
      try {
        const row = this.claim();
        if (row) await this.deliver(row, handler);
        else await this.waitForWork();
        this.consecutiveFailures = 0;
      } catch (error) {
        // 任何一步的資料庫錯誤（磁碟滿、暫時鎖定…）都不能讓迴圈結束：
        // 迴圈一旦結束，排程仍會繼續送入訊息，卻再也沒有人處理。
        this.consecutiveFailures += 1;
        this.options.log?.({
          event: "queue_loop_failed",
          queue: this.name,
          consecutiveFailures: this.consecutiveFailures,
          error: error instanceof Error ? error.message : String(error),
        });
        await this.pause(
          Math.min(
            MAX_BACKOFF_MS,
            (this.options.errorBackoffMs ?? 500) *
              2 ** this.consecutiveFailures,
          ),
        );
      }
    }
  }

  /**
   * 健康狀態：迴圈已結束、連續失敗、或長時間沒有前進時回報異常，
   * 讓容器的健康檢查（與 restart 策略）可以發現。處理中的訊息不算停滯。
   */
  consumerHealth() {
    if (!this.running || this.stopping) return { ok: true as const };
    if (this.crashed) return { ok: false as const, reason: "loop exited" };
    if (this.consecutiveFailures >= STALLED_AFTER_FAILURES)
      return { ok: false as const, reason: "repeated database errors" };
    if (!this.inFlight && Date.now() - this.lastLoopAt > STALLED_AFTER_MS)
      return { ok: false as const, reason: "loop is not advancing" };
    return { ok: true as const };
  }

  private pause(ms: number) {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.wake === done) this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
    });
  }

  private waitForWork() {
    const idlePollMs = this.options.idlePollMs ?? 5_000;
    const next = this.db
      .prepare(
        "SELECT MIN(MAX(visible_at, COALESCE(leased_until, 0))) AS at FROM queue_messages WHERE queue = ?",
      )
      .get(this.name) as { at: number | null };
    const untilNext =
      next.at === null ? idlePollMs : Math.max(0, next.at - this.now());
    const waitMs = Math.max(10, Math.min(idlePollMs, untilNext));
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.wake === done) this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      this.wake = done;
    });
  }

  private async deliver(row: MessageRow, handler: QueueHandler<Body>) {
    let outcome: "ack" | "retry" | undefined;
    let retryDelaySeconds: number | undefined;
    let body: Body;
    try {
      body = JSON.parse(row.body) as Body;
    } catch {
      this.deadLetter(row, "Message body is not valid JSON.");
      return;
    }

    const message = {
      id: row.id,
      timestamp: new Date(row.created_at),
      body,
      attempts: row.attempts,
      ack() {
        outcome ??= "ack";
      },
      retry(options?: QueueRetryOptions) {
        if (outcome === "ack") return;
        outcome = "retry";
        retryDelaySeconds = options?.delaySeconds;
      },
    } as unknown as Message<Body>;
    const batch = {
      queue: this.name,
      messages: [message],
      ackAll() {
        message.ack();
      },
      retryAll(options?: QueueRetryOptions) {
        message.retry(options);
      },
    } as unknown as MessageBatch<Body>;

    this.inFlight = { id: row.id };
    const renewLease = setInterval(() => {
      try {
        this.db
          .prepare("UPDATE queue_messages SET leased_until = ? WHERE id = ?")
          .run(this.now() + LEASE_MS, row.id);
      } catch {
        // 續租失敗只影響重啟後的重送時間。
      }
    }, LEASE_RENEW_MS);
    renewLease.unref?.();

    let failure: string | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        handler(batch),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Queue handler timed out.")),
            this.options.invocationTimeoutMs ?? DEFAULT_INVOCATION_TIMEOUT_MS,
          );
          timeout.unref?.();
        }),
      ]);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
      // handler 失敗時，尚未明確 ack 的訊息一律重試。
      if (outcome !== "ack") outcome = "retry";
      this.options.log?.({
        event: "queue_handler_failed",
        queue: this.name,
        messageId: row.id,
        attempts: row.attempts,
        error: failure,
      });
    } finally {
      if (timeout) clearTimeout(timeout);
      clearInterval(renewLease);
      this.inFlight = undefined;
    }

    if (outcome !== "retry") {
      this.db.prepare("DELETE FROM queue_messages WHERE id = ?").run(row.id);
      return;
    }
    const maxRetries = this.options.maxRetries ?? 3;
    if (row.attempts > maxRetries) {
      this.deadLetter(row, failure ?? "Retry limit exceeded.");
      return;
    }
    const delaySeconds =
      retryDelaySeconds ??
      (this.options.retryDelaySeconds ?? defaultRetryDelaySeconds)(
        row.attempts,
      );
    this.db
      .prepare(
        "UPDATE queue_messages SET leased_until = NULL, visible_at = ?, last_error = ? WHERE id = ?",
      )
      .run(
        this.now() + Math.max(0, delaySeconds) * 1000,
        failure ?? null,
        row.id,
      );
  }

  private deadLetter(row: MessageRow, reason: string) {
    const move = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO queue_dead_letters
             (id, queue, body, created_at, failed_at, attempts, last_error)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.id,
          this.name,
          row.body,
          row.created_at,
          this.now(),
          row.attempts,
          reason,
        );
      this.db.prepare("DELETE FROM queue_messages WHERE id = ?").run(row.id);
    });
    move();
    this.options.log?.({
      event: "queue_message_dead_lettered",
      queue: this.name,
      messageId: row.id,
      attempts: row.attempts,
    });
  }
}
