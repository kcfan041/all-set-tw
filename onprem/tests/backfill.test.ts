import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { appendCathayDepositTransactions } from "../../apps/worker/src/sources/cathaybk/connector";
import { assertCathayDepositQuery } from "../../apps/worker/src/sources/cathaybk/protocol";
import { BackfillStore } from "../src/platform/backfill";
import { initializePlatformDatabase } from "../src/platform/platform-db";

// 帳號、日期與金額皆為合成資料。「近 1 年」的實際查詢起日尚未以真實帳戶驗證。
const accountNumber = "123456789012";
const accountId = `bank:cathaybk:${accountNumber}`;

function store() {
  const db = new Database(":memory:");
  initializePlatformDatabase(db);
  return new BackfillStore(db);
}

function query(startDate: string, endDate: string) {
  return {
    content: { queryFilters: [{ accountNumber, startDate, endDate }] },
  };
}

describe("歷史回補請求", () => {
  it("請求只生效一次：資料寫入後結案，之後的同步回到固定範圍", async () => {
    const backfill = store();
    const binding = backfill.binding();
    expect(await binding.pending("cathaybk")).toBeUndefined();

    backfill.request("cathaybk");
    expect(await binding.pending("cathaybk")).toEqual({
      depositLookbackDays: 365,
    });
    // 同步失敗或等待驗證碼時不會呼叫 complete，請求必須保留。
    expect(await binding.pending("cathaybk")).toEqual({
      depositLookbackDays: 365,
    });

    await binding.complete("cathaybk", {
      depositTransactions: 42,
      earliestPostedDate: "2025-12-11",
    });
    expect(await binding.pending("cathaybk")).toBeUndefined();
    expect(backfill.status()[0]).toMatchObject({
      connectorId: "cathaybk",
      pending: undefined,
      lastResult: {
        depositTransactions: 42,
        earliestPostedDate: "2025-12-11",
        depositLookbackDays: 365,
      },
    });
  });

  it("不支援的來源與不認得的天數都不會改變同步範圍", async () => {
    const db = new Database(":memory:");
    initializePlatformDatabase(db);
    const backfill = new BackfillStore(db);
    expect(await backfill.binding().pending("esun")).toBeUndefined();
    db.prepare("INSERT INTO platform_meta (key, value) VALUES (?, ?)").run(
      "backfill_pending:cathaybk",
      JSON.stringify({ depositLookbackDays: 3650, requestedAt: "x" }),
    );
    expect(await backfill.binding().pending("cathaybk")).toBeUndefined();
  });

  it("可以取消尚未執行的請求", () => {
    const backfill = store();
    backfill.request("cathaybk");
    expect(backfill.cancel("cathaybk")).toBe(true);
    expect(backfill.pending("cathaybk")).toBeUndefined();
    expect(backfill.cancel("cathaybk")).toBe(false);
  });
});

describe("國泰近 1 年查詢", () => {
  it("只接受約一年的查詢期間，90 天請求不能當成一年的結果", () => {
    for (const start of ["2025-12-10", "2025-12-11", "2025-12-09"])
      expect(() =>
        assertCathayDepositQuery(
          query(start, "2026-12-10"),
          accountNumber,
          365,
        ),
      ).not.toThrow();
    expect(() =>
      assertCathayDepositQuery(
        query("2026-09-12", "2026-12-10"),
        accountNumber,
        365,
      ),
    ).toThrow("帳號或期間不符");
    expect(() =>
      assertCathayDepositQuery(
        query("2024-12-10", "2026-12-10"),
        accountNumber,
        365,
      ),
    ).toThrow("帳號或期間不符");
    // 固定範圍的檢查維持精確比對。
    expect(() =>
      assertCathayDepositQuery(
        query("2025-12-10", "2026-12-10"),
        accountNumber,
        90,
      ),
    ).toThrow("帳號或期間不符");
  });

  it("一年的結果與 90 天的結果對同一筆交易產生相同的識別碼，不會重複", () => {
    const recent = [
      {
        accountDate: "2026-11-03",
        incomeAmt: 0,
        expendAmt: 120,
        description: "超商",
      },
      {
        accountDate: "2026-11-03",
        incomeAmt: 0,
        expendAmt: 120,
        description: "超商",
      },
      {
        accountDate: "2026-12-01",
        incomeAmt: 50000,
        expendAmt: 0,
        description: "薪資",
      },
    ];
    const older = [
      {
        accountDate: "2026-02-03",
        incomeAmt: 0,
        expendAmt: 120,
        description: "超商",
      },
      {
        accountDate: "2026-03-01",
        incomeAmt: 50000,
        expendAmt: 0,
        description: "薪資",
      },
    ];
    type Target = Parameters<typeof appendCathayDepositTransactions>[0];
    const ninetyDays: Target = [];
    const oneYear: Target = [];
    appendCathayDepositTransactions(ninetyDays, recent, accountId, "TWD");
    appendCathayDepositTransactions(
      oneYear,
      [...older, ...recent],
      accountId,
      "TWD",
    );
    const yearIds = oneYear.map((transaction) => transaction.sourceId);
    expect(new Set(yearIds).size).toBe(5);
    for (const transaction of ninetyDays)
      expect(yearIds).toContain(transaction.sourceId);
  });
});
