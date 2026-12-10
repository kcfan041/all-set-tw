// 一次性歷史回補請求（見 docs/adr/0005）。
//
// 上游把同步回溯範圍固定為最近 3 個月。地端允許使用者對個別來源提出一次回補請求：
// 下一次「手動」同步改用該來源網銀提供的較長查詢期間，資料寫入後請求自動結案。
// 請求存在 platform_meta，CLI 與服務行程共用。
import type Database from "better-sqlite3";
import {
  deletePlatformMeta,
  getPlatformMeta,
  setPlatformMeta,
} from "./platform-db";

type SqliteDatabase = Database.Database;

/**
 * 支援回補的來源與查詢天數。只有 connector 已實作較長期間的來源才能列在這裡；
 * 國泰對應網銀存款明細的「近 1 年」選項，尚未以真實帳戶驗證。
 */
export const BACKFILL_CONNECTORS = {
  cathaybk: { depositLookbackDays: 365, label: "國泰世華臺幣存款明細近 1 年" },
} as const;

export type BackfillConnectorId = keyof typeof BACKFILL_CONNECTORS;

export type BackfillHistorySummary = {
  coveredFrom: string;
  requests: number;
  maxRowsPerRequest: number;
  stopReason?: string;
};

export type BackfillSummary = {
  depositTransactions: number;
  earliestPostedDate?: string;
  history?: BackfillHistorySummary;
};

/** 可以要求的最早起日；更早的日期幾乎一定是輸入錯誤。 */
export const BACKFILL_EARLIEST_FROM = "2000-01-01";

/** 回補起日必須是真實存在、不晚於今天、不早於下限的 YYYY-MM-DD。 */
export function isValidBackfillFrom(value: unknown, now = new Date()) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const time = Date.parse(`${value}T00:00:00.000Z`);
  return (
    Number.isFinite(time) &&
    new Date(time).toISOString().slice(0, 10) === value &&
    value >= BACKFILL_EARLIEST_FROM &&
    value <= now.toISOString().slice(0, 10)
  );
}

export type BackfillState = {
  connectorId: BackfillConnectorId;
  pending?: {
    depositLookbackDays: number;
    /** 「近 1 年」以前要補到的起日；沒有值時只補近 1 年。 */
    historyFrom?: string;
    requestedAt: string;
  };
  lastResult?: BackfillSummary & {
    depositLookbackDays: number;
    historyFrom?: string;
    completedAt: string;
  };
};

export function isBackfillConnector(
  connectorId: string,
): connectorId is BackfillConnectorId {
  return Object.hasOwn(BACKFILL_CONNECTORS, connectorId);
}

const pendingKey = (connectorId: string) => `backfill_pending:${connectorId}`;
const resultKey = (connectorId: string) => `backfill_result:${connectorId}`;

function readJson<T>(db: SqliteDatabase, key: string): T | undefined {
  const value = getPlatformMeta(db, key);
  if (!value) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

export class BackfillStore {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly log: (entry: Record<string, unknown>) => void = () => {},
    /** 請求結案後執行的後續工作（例如重算淨值走勢）；失敗只記錄，不影響已寫入的同步結果。 */
    private readonly afterCompleted?: (connectorId: string) => Promise<void>,
  ) {}

  request(
    connectorId: BackfillConnectorId,
    options: { historyFrom?: string } = {},
    now = new Date(),
  ) {
    if (
      options.historyFrom !== undefined &&
      !isValidBackfillFrom(options.historyFrom, now)
    )
      throw new Error("Invalid backfill start date.");
    const pending = {
      depositLookbackDays: BACKFILL_CONNECTORS[connectorId].depositLookbackDays,
      historyFrom: options.historyFrom,
      requestedAt: now.toISOString(),
    };
    setPlatformMeta(this.db, pendingKey(connectorId), JSON.stringify(pending));
    return pending;
  }

  cancel(connectorId: BackfillConnectorId) {
    const had = this.pending(connectorId) !== undefined;
    deletePlatformMeta(this.db, pendingKey(connectorId));
    return had;
  }

  pending(connectorId: string) {
    if (!isBackfillConnector(connectorId)) return undefined;
    const pending = readJson<NonNullable<BackfillState["pending"]>>(
      this.db,
      pendingKey(connectorId),
    );
    // 天數只接受目前程式支援的值；被竄改或舊版留下的請求視為不存在。
    if (
      pending?.depositLookbackDays !==
      BACKFILL_CONNECTORS[connectorId].depositLookbackDays
    )
      return undefined;
    if (
      pending.historyFrom !== undefined &&
      !isValidBackfillFrom(pending.historyFrom)
    )
      return undefined;
    return pending;
  }

  complete(connectorId: string, summary: BackfillSummary, now = new Date()) {
    const pending = this.pending(connectorId);
    if (!pending || !isBackfillConnector(connectorId)) return;
    setPlatformMeta(
      this.db,
      resultKey(connectorId),
      JSON.stringify({
        depositTransactions: summary.depositTransactions,
        earliestPostedDate: summary.earliestPostedDate,
        history: summary.history,
        depositLookbackDays: pending.depositLookbackDays,
        historyFrom: pending.historyFrom,
        completedAt: now.toISOString(),
      }),
    );
    deletePlatformMeta(this.db, pendingKey(connectorId));
    this.log({
      event: "onprem_backfill_completed",
      connectorId,
      depositLookbackDays: pending.depositLookbackDays,
      depositTransactions: summary.depositTransactions,
      earliestPostedDate: summary.earliestPostedDate,
      historyFrom: pending.historyFrom,
      history: summary.history,
    });
  }

  status(): BackfillState[] {
    return (Object.keys(BACKFILL_CONNECTORS) as BackfillConnectorId[]).map(
      (connectorId) => ({
        connectorId,
        pending: this.pending(connectorId),
        lastResult: readJson<NonNullable<BackfillState["lastResult"]>>(
          this.db,
          resultKey(connectorId),
        ),
      }),
    );
  }

  /** 交給上游 Env.ONPREM_BACKFILL 的 binding。 */
  binding() {
    return {
      pending: async (connectorId: string) => {
        const pending = this.pending(connectorId);
        if (!pending) return undefined;
        this.log({
          event: "onprem_backfill_applied",
          connectorId,
          depositLookbackDays: pending.depositLookbackDays,
          historyFrom: pending.historyFrom,
        });
        return {
          depositLookbackDays: pending.depositLookbackDays,
          depositHistoryFrom: pending.historyFrom,
        };
      },
      complete: async (connectorId: string, summary: BackfillSummary) => {
        if (!this.pending(connectorId)) return;
        this.complete(connectorId, summary);
        try {
          await this.afterCompleted?.(connectorId);
        } catch (error) {
          this.log({
            event: "onprem_backfill_followup_failed",
            connectorId,
            errorType: error instanceof Error ? error.name : "UNKNOWN_ERROR",
          });
        }
      },
    };
  }
}
