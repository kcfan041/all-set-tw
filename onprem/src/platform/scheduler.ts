// Workers Cron Triggers 的本機實作。上游 wrangler.app.toml 使用 "*/10 * * * *"：
// 每 10 分鐘觸發一次 scheduled()，由它做 stalled run 復原並把排程同步丟進 Queue。
//
// 上游排程以資料庫狀態為準（sync_jobs.next_run_at <= now），停機期間錯過的 tick
// 不需要補跑；下一次 tick 自然會處理所有到期工作。
import type Database from "better-sqlite3";

type SqliteDatabase = Database.Database;

export type ScheduledTask = {
  name: string;
  /** 對齊牆上時鐘的間隔，例如 10 分鐘 → :00、:10、:20…。 */
  intervalMinutes: number;
  /** 啟動後先跑一次（延遲毫秒）；用來在重啟後立刻復原中斷的工作。 */
  runOnStartDelayMs?: number;
  run: (scheduledTime: number) => Promise<void>;
};

const RUN_HISTORY_LIMIT = 500;

export function nextAlignedTick(now: number, intervalMinutes: number) {
  const intervalMs = intervalMinutes * 60_000;
  return (Math.floor(now / intervalMs) + 1) * intervalMs;
}

export class LocalScheduler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly running = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly options: {
      now?: () => number;
      log?: (event: Record<string, unknown>) => void;
    } = {},
  ) {}

  private now() {
    return (this.options.now ?? Date.now)();
  }

  register(task: ScheduledTask) {
    if (task.intervalMinutes < 1)
      throw new Error("Scheduler interval must be at least one minute.");
    if (task.runOnStartDelayMs !== undefined) {
      this.timers.set(
        `${task.name}:start`,
        setTimeout(() => {
          this.timers.delete(`${task.name}:start`);
          void this.fire(task, this.now());
        }, task.runOnStartDelayMs),
      );
    }
    this.arm(task);
  }

  private arm(task: ScheduledTask) {
    if (this.stopped) return;
    const scheduledTime = nextAlignedTick(this.now(), task.intervalMinutes);
    this.timers.set(
      task.name,
      setTimeout(
        () => {
          void this.fire(task, scheduledTime);
          this.arm(task);
        },
        Math.max(0, scheduledTime - this.now()),
      ),
    );
  }

  /** 也供測試與 CLI 手動觸發。上一輪尚未結束時略過，不重疊執行。 */
  async fire(task: ScheduledTask, scheduledTime: number) {
    if (this.stopped) return;
    if (this.running.has(task.name)) {
      this.record(task.name, scheduledTime, this.now(), "skipped_overlap");
      this.options.log?.({
        event: "scheduler_tick_skipped",
        task: task.name,
        reason: "previous run still in progress",
      });
      return;
    }
    const startedAt = this.now();
    const execution = (async () => {
      // 紀錄寫不進去不應該讓這一輪排程消失，也不能變成未處理的 rejection。
      let id: number | undefined;
      try {
        id = this.record(task.name, scheduledTime, startedAt, "running");
      } catch (error) {
        this.options.log?.({
          event: "scheduler_record_failed",
          task: task.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        await task.run(scheduledTime);
        this.finish(id, "completed");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.finish(id, "failed", message);
        this.options.log?.({
          event: "scheduler_tick_failed",
          task: task.name,
          error: message,
        });
      }
    })();
    this.running.set(task.name, execution);
    try {
      await execution;
    } finally {
      this.running.delete(task.name);
    }
  }

  private record(
    task: string,
    scheduledAt: number,
    startedAt: number,
    status: string,
  ) {
    const info = this.db
      .prepare(
        "INSERT INTO scheduler_runs (task, scheduled_at, started_at, status, finished_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        task,
        scheduledAt,
        startedAt,
        status,
        status === "running" ? null : startedAt,
      );
    this.db
      .prepare(
        `DELETE FROM scheduler_runs WHERE task = ? AND id NOT IN (
           SELECT id FROM scheduler_runs WHERE task = ? ORDER BY id DESC LIMIT ?)`,
      )
      .run(task, task, RUN_HISTORY_LIMIT);
    return Number(info.lastInsertRowid);
  }

  private finish(id: number | undefined, status: string, error?: string) {
    if (id === undefined) return;
    try {
      this.finishRecord(id, status, error);
    } catch {
      // 只影響歷史紀錄。
    }
  }

  private finishRecord(id: number, status: string, error?: string) {
    this.db
      .prepare(
        "UPDATE scheduler_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?",
      )
      .run(status, this.now(), error ?? null, id);
  }

  /** 上次程序結束時仍標示為 running 的紀錄，代表被中斷。 */
  markInterruptedRuns() {
    this.db
      .prepare(
        "UPDATE scheduler_runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'",
      )
      .run(this.now());
  }

  async stop(graceMs = 10_000) {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(this.running.values()),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
}
