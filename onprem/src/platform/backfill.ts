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

export type BackfillSummary = {
  depositTransactions: number;
  earliestPostedDate?: string;
};

export type BackfillState = {
  connectorId: BackfillConnectorId;
  pending?: { depositLookbackDays: number; requestedAt: string };
  lastResult?: BackfillSummary & {
    depositLookbackDays: number;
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
  ) {}

  request(connectorId: BackfillConnectorId, now = new Date()) {
    const pending = {
      depositLookbackDays: BACKFILL_CONNECTORS[connectorId].depositLookbackDays,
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
        depositLookbackDays: pending.depositLookbackDays,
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
        });
        return { depositLookbackDays: pending.depositLookbackDays };
      },
      complete: async (connectorId: string, summary: BackfillSummary) => {
        this.complete(connectorId, summary);
      },
    };
  }
}
