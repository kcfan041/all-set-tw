import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { LocalD1Database } from "../src/d1/database";
import { applyMigrations } from "../src/d1/migrations";
import {
  backfillDepositBalanceSnapshots,
  deriveDailyClosings,
  rebuildDepositBalanceHistory,
} from "../src/platform/balance-history";

// 資料皆為合成。預期依據：日終餘額 = 次一個交易日的日終餘額 − 次一個交易日的交易合計，
// 而且必須等於當天某一筆交易的「交易後餘額」。
const MIGRATIONS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../apps/worker/migrations",
);
const stamp = "2026-12-10T03:00:00.000Z";

function appDatabase() {
  const app = new Database(":memory:");
  applyMigrations(app, MIGRATIONS);
  app
    .prepare(
      `INSERT INTO bank_accounts (id, connector_id, source_id, account_type, currency, created_at, updated_at)
       VALUES ('acct', 'cathaybk', 'bank:cathaybk:123456789012', 'savings', 'TWD', ?, ?)`,
    )
    .run(stamp, stamp);
  return app;
}

function addTransaction(
  app: Database.Database,
  id: string,
  accountDate: string,
  amount: number,
  balance: number | undefined,
) {
  app
    .prepare(
      `INSERT INTO bank_transactions (id, connector_id, account_id, source_id, posted_date, amount, currency, description, raw_payload, created_at, updated_at)
       VALUES (?, 'cathaybk', 'acct', ?, ?, ?, 'TWD', '合成交易', ?, ?, ?)`,
    )
    .run(
      id,
      id,
      accountDate,
      amount,
      JSON.stringify({ accountDate: `${accountDate}T00:00:00`, balance }),
      stamp,
      stamp,
    );
}

function addRealSnapshot(app: Database.Database, balance: number) {
  app
    .prepare(
      `INSERT INTO bank_balance_snapshots (id, connector_id, account_id, source_id, balance, currency, as_of_at, created_at, updated_at)
       VALUES ('real', 'cathaybk', 'acct', 'real', ?, 'TWD', ?, ?, ?)`,
    )
    .run(balance, stamp, stamp, stamp);
}

describe("以交易餘額回推每日餘額", () => {
  it("同一天多筆交易不論順序，日終餘額都正確，並推回開戶前的餘額", () => {
    const result = deriveDailyClosings(
      [
        // 2026-03-02：1000 → 700 → 1200，資料順序刻意打亂
        { day: "2026-03-02", amount: 500, balance: 1200 },
        { day: "2026-03-02", amount: -300, balance: 700 },
        { day: "2026-03-01", amount: 1000, balance: 1000 },
        { day: "2026-03-05", amount: -200, balance: 1000 },
      ],
      1000,
    );
    expect(result).toEqual({
      ok: true,
      openingBalance: 0,
      closings: [
        { day: "2026-03-01", balance: 1000 },
        { day: "2026-03-02", balance: 1200 },
        { day: "2026-03-05", balance: 1000 },
      ],
    });
  });

  it("缺少一筆交易時對不上銀行的餘額，不產生任何結果", () => {
    expect(
      deriveDailyClosings(
        [
          { day: "2026-03-01", amount: 1000, balance: 1000 },
          // 少了 2026-03-02 的 -300
          { day: "2026-03-05", amount: -200, balance: 500 },
        ],
        500,
      ),
    ).toEqual({ ok: false, mismatchedDays: 1 });
  });
});

describe("存款淨值走勢回補", () => {
  it("補上第一次同步以前的每日快照並重算走勢，不改動真實快照，可重複執行", async () => {
    const app = appDatabase();
    addTransaction(app, "t1", "2026-03-01", 1000, 1000);
    addTransaction(app, "t2", "2026-03-02", -300, 700);
    addTransaction(app, "t3", "2026-12-10", 50, 750);
    addRealSnapshot(app, 750);

    const d1 = new LocalD1Database(app).asBinding();
    const first = await rebuildDepositBalanceHistory(app, d1, "cathaybk");
    expect(first.accounts).toEqual([
      {
        account: "***9012",
        status: "written",
        snapshots: 2,
        from: "2026-03-01",
        to: "2026-03-02",
      },
    ]);
    await rebuildDepositBalanceHistory(app, d1, "cathaybk");

    const snapshots = app
      .prepare(
        "SELECT substr(as_of_at, 1, 10) AS day, balance, source_id AS sourceId FROM bank_balance_snapshots ORDER BY as_of_at",
      )
      .all() as Array<{ day: string; balance: number; sourceId: string }>;
    expect(snapshots.map(({ day, balance }) => [day, balance])).toEqual([
      ["2026-03-01", 1000],
      ["2026-03-02", 700],
      ["2026-12-10", 750],
    ]);
    expect(snapshots.at(-1)!.sourceId).toBe("real");

    const history = app
      .prepare(
        "SELECT date, net_worth AS netWorth FROM net_worth_history WHERE source = 'bank' AND asset_type = 'deposit' AND date IN ('2026-02-28', '2026-03-01', '2026-03-02', '2026-06-15', '2026-12-10') ORDER BY date",
      )
      .all();
    // 沒有交易的日子沿用前一個日終餘額；開戶前沒有資料點。
    expect(history).toEqual([
      { date: "2026-03-01", netWorth: 1000 },
      { date: "2026-03-02", netWorth: 700 },
      { date: "2026-06-15", netWorth: 700 },
      { date: "2026-12-10", netWorth: 750 },
    ]);
  });

  it("交易不完整或缺少餘額時不寫入任何快照", () => {
    const mismatch = appDatabase();
    addTransaction(mismatch, "t1", "2026-03-01", 1000, 1000);
    addTransaction(mismatch, "t3", "2026-12-10", 50, 750);
    addRealSnapshot(mismatch, 750);
    expect(
      backfillDepositBalanceSnapshots(mismatch, "cathaybk").results,
    ).toEqual([
      { account: "***9012", status: "balance_mismatch", mismatchedDays: 1 },
    ]);

    const missing = appDatabase();
    addTransaction(missing, "t1", "2026-03-01", 1000, undefined);
    addRealSnapshot(missing, 1000);
    expect(
      backfillDepositBalanceSnapshots(missing, "cathaybk").results,
    ).toEqual([{ account: "***9012", status: "rows_without_balance" }]);

    for (const app of [mismatch, missing])
      expect(
        app
          .prepare(
            "SELECT COUNT(*) AS count FROM bank_balance_snapshots WHERE source_id LIKE 'balance-history:%'",
          )
          .get(),
      ).toEqual({ count: 0 });
  });
});
