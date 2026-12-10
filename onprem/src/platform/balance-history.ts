// 歷史回補後，把存款的淨值走勢往回延伸（見 docs/adr/0005 的補充）。
//
// 走勢來自餘額快照，回補只寫入交易。國泰的每筆存款交易帶有「交易後餘額」與帳務日，
// 所以可以從目前的餘額往回逐日扣掉當天的交易，得到每個帳務日的日終餘額。
// 每一天都要對得上銀行回傳的餘額（日終餘額必須是當天某一筆的交易後餘額）；
// 只要有一天對不上，代表交易不完整或順序假設不成立，整個帳戶不寫入。
import type Database from "better-sqlite3";
import { rebuildBankDepositHistoryRange } from "../../../apps/worker/src/features/net-worth/service";

type SqliteDatabase = Database.Database;

/** 交易的原始資料帶有交易後餘額與帳務日的來源。 */
export const BALANCE_HISTORY_CONNECTORS = ["cathaybk"] as const;
export type BalanceHistoryConnectorId =
  (typeof BALANCE_HISTORY_CONNECTORS)[number];

export function isBalanceHistoryConnector(
  connectorId: string,
): connectorId is BalanceHistoryConnectorId {
  return (BALANCE_HISTORY_CONNECTORS as readonly string[]).includes(
    connectorId,
  );
}

export type DatedBalanceRow = {
  /** 帳務日（YYYY-MM-DD）。 */
  day: string;
  /** 帶正負號的金額：存入為正，支出為負。 */
  amount: number;
  /** 這筆交易之後的餘額。 */
  balance: number;
};

export type DailyClosing = { day: string; balance: number };

/**
 * 從最新餘額往回推每個有交易的帳務日的日終餘額。
 * 任何一天的日終餘額不是當天某筆交易的交易後餘額時回傳 mismatch。
 */
export function deriveDailyClosings(
  rows: DatedBalanceRow[],
  latestBalance: number,
):
  | { ok: true; closings: DailyClosing[]; openingBalance: number }
  | { ok: false; mismatchedDays: number } {
  const byDay = new Map<string, DatedBalanceRow[]>();
  for (const row of rows) {
    const day = byDay.get(row.day);
    if (day) day.push(row);
    else byDay.set(row.day, [row]);
  }
  const closings: DailyClosing[] = [];
  let closing = latestBalance;
  let mismatchedDays = 0;
  for (const day of [...byDay.keys()].sort().reverse()) {
    const dayRows = byDay.get(day)!;
    if (!dayRows.some((row) => row.balance === closing)) mismatchedDays += 1;
    closings.push({ day, balance: closing });
    closing -= dayRows.reduce((sum, row) => sum + row.amount, 0);
  }
  if (mismatchedDays > 0) return { ok: false, mismatchedDays };
  return { ok: true, closings: closings.reverse(), openingBalance: closing };
}

export type BalanceHistoryAccountResult = {
  /** 帳號末四碼以外不輸出任何帳戶識別資訊。 */
  account: string;
  status:
    | "written"
    | "no_transactions"
    | "no_snapshot"
    | "rows_without_balance"
    | "balance_mismatch";
  snapshots?: number;
  from?: string;
  to?: string;
  mismatchedDays?: number;
};

const DAY = /^\d{4}-\d{2}-\d{2}/;
const SOURCE_PREFIX = "balance-history:";

function readRow(amount: number, rawPayload: string | null) {
  let raw: unknown;
  try {
    raw = JSON.parse(rawPayload ?? "");
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const { balance, accountDate } = raw as Record<string, unknown>;
  if (
    !Number.isSafeInteger(amount) ||
    typeof balance !== "number" ||
    !Number.isSafeInteger(balance) ||
    typeof accountDate !== "string" ||
    !DAY.test(accountDate.trim().replace(/\//g, "-"))
  )
    return undefined;
  return {
    day: accountDate.trim().replace(/\//g, "-").slice(0, 10),
    amount,
    balance,
  };
}

/**
 * 為存款帳戶補上第一次同步以前的每日餘額快照。可以重複執行：補上的快照以固定的 id 覆寫，
 * 實際同步取得的快照不會被改動。回傳各帳戶的結果與補上的最早日期。
 */
export function backfillDepositBalanceSnapshots(
  app: SqliteDatabase,
  connectorId: BalanceHistoryConnectorId,
  now = new Date(),
) {
  const accounts = app
    .prepare(
      `SELECT id, source_id AS sourceId, currency FROM bank_accounts
       WHERE connector_id = ? AND canonical_account_id IS NULL
         AND COALESCE(account_type, 'unknown') NOT IN ('credit', 'loan')`,
    )
    .all(connectorId) as Array<{
    id: string;
    sourceId: string;
    currency: string | null;
  }>;
  const results: BalanceHistoryAccountResult[] = [];
  const stamp = now.toISOString();
  const insert = app.prepare(
    `INSERT INTO bank_balance_snapshots
       (id, connector_id, account_id, source_id, balance, currency, as_of_at, raw_payload, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       balance = excluded.balance, as_of_at = excluded.as_of_at, updated_at = excluded.updated_at`,
  );
  let earliest: string | undefined;

  for (const account of accounts) {
    const label = `***${account.sourceId.replace(/\D/g, "").slice(-4)}`;
    const transactions = app
      .prepare(
        "SELECT amount, raw_payload AS rawPayload FROM bank_transactions WHERE account_id = ?",
      )
      .all(account.id) as Array<{ amount: number; rawPayload: string | null }>;
    if (transactions.length === 0) {
      results.push({ account: label, status: "no_transactions" });
      continue;
    }
    const real = app
      .prepare(
        `SELECT balance, substr(as_of_at, 1, 10) AS day,
           (SELECT MIN(substr(as_of_at, 1, 10)) FROM bank_balance_snapshots
            WHERE account_id = @id AND source_id NOT LIKE '${SOURCE_PREFIX}%') AS firstDay
         FROM bank_balance_snapshots
         WHERE account_id = @id AND source_id NOT LIKE '${SOURCE_PREFIX}%'
         ORDER BY as_of_at DESC, updated_at DESC LIMIT 1`,
      )
      .get({ id: account.id }) as
      { balance: number; day: string; firstDay: string } | undefined;
    if (!real) {
      results.push({ account: label, status: "no_snapshot" });
      continue;
    }
    const rows = transactions.map((transaction) =>
      readRow(transaction.amount, transaction.rawPayload),
    );
    if (rows.some((row) => row === undefined)) {
      results.push({ account: label, status: "rows_without_balance" });
      continue;
    }
    const derived = deriveDailyClosings(
      rows as DatedBalanceRow[],
      real.balance,
    );
    if (!derived.ok) {
      results.push({
        account: label,
        status: "balance_mismatch",
        mismatchedDays: derived.mismatchedDays,
      });
      continue;
    }
    // 第一次實際同步當天與之後的日子已有真實快照，不覆蓋。
    const closings = derived.closings.filter(
      (closing) => closing.day < real.firstDay,
    );
    app.transaction(() => {
      // 上一次補的快照先清掉：交易有增減時，日期可能不同。
      app
        .prepare(
          `DELETE FROM bank_balance_snapshots WHERE account_id = ? AND source_id LIKE '${SOURCE_PREFIX}%'`,
        )
        .run(account.id);
      for (const closing of closings)
        insert.run(
          `${SOURCE_PREFIX}${account.id}:${closing.day}`,
          connectorId,
          account.id,
          `${SOURCE_PREFIX}${account.id}:${closing.day}`,
          closing.balance,
          account.currency ?? "TWD",
          // 台灣時間當天 23:59:59；UTC 日期與帳務日相同。
          `${closing.day}T15:59:59.000Z`,
          JSON.stringify({ source: "transaction_balance_backfill" }),
          stamp,
          stamp,
        );
    })();
    const from = closings[0]?.day;
    if (from && (!earliest || from < earliest)) earliest = from;
    results.push({
      account: label,
      status: "written",
      snapshots: closings.length,
      from,
      to: closings.at(-1)?.day,
    });
  }
  return { results, earliest };
}

/** 補上歷史快照後，重算存款的每日淨值走勢。 */
export async function rebuildDepositBalanceHistory(
  app: SqliteDatabase,
  d1: D1Database,
  connectorId: BalanceHistoryConnectorId,
) {
  const { results, earliest } = backfillDepositBalanceSnapshots(
    app,
    connectorId,
  );
  const history = earliest
    ? await rebuildBankDepositHistoryRange(d1, earliest)
    : { dates: 0 };
  return { accounts: results, history };
}
