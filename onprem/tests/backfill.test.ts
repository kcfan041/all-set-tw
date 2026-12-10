import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { appendCathayDepositTransactions } from "../../apps/worker/src/sources/cathaybk/connector";
import { assertCathayDepositQuery } from "../../apps/worker/src/sources/cathaybk/protocol";
import {
  cathayHistoryPeriods,
  fetchCathayDepositHistory,
} from "../../apps/worker/src/sources/cathaybk/deposit-history";
import { BackfillStore, isValidBackfillFrom } from "../src/platform/backfill";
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

// 以下皆為合成資料。重送查詢的做法沒有以真實帳戶驗證：銀行是否接受、單次期間與最早可查日期的
// 上限、回應是否截斷，都只能由帳戶持有人確認。這裡驗證的是「不符預期就停、不寫入可疑資料」。
describe("國泰近 1 年以前的分段回補", () => {
  const template = {
    url: "https://bank.invalid/api/B_ACCT_Q_TransferDetail",
    headers: {
      authorization: "Bearer synthetic",
      "content-type": "application/json",
      cookie: "synthetic=1",
      "user-agent": "synthetic",
      "sec-fetch-mode": "cors",
      referer: "https://bank.invalid/page",
    },
    body: {
      functionSeqNo: "2026121013000012345678-1234-1234-1234-123456789012",
      content: {
        customerId: "synthetic-customer",
        queryFilters: [
          { accountNumber, startDate: "2025-12-11", endDate: "2026-12-10" },
        ],
      },
    },
  };

  type Sent = {
    functionSeqNo: string;
    content: {
      customerId: string;
      queryFilters: Array<{
        accountNumber: string;
        startDate: string;
        endDate: string;
      }>;
    };
  };

  function fakePage(
    reply: (sent: Sent, headers: Record<string, string>) => unknown,
  ) {
    const sent: Sent[] = [];
    return {
      sent,
      page: {
        evaluate: (async (
          _run: unknown,
          _url: string,
          headers: Record<string, string>,
          body: string,
        ) => {
          const query = JSON.parse(body) as Sent;
          sent.push(query);
          return { status: 200, text: JSON.stringify(reply(query, headers)) };
        }) as never,
      },
    };
  }

  const success = (accountDate: string | undefined) => ({
    returnCode: "0000",
    content: {
      datas: [
        accountDate
          ? {
              accountNumber,
              queryStatus: "Success",
              details: [
                { accountDate, incomeAmt: 0, expendAmt: 10, description: "x" },
              ],
            }
          : { accountNumber, queryStatus: "NoData", details: [] },
      ],
    },
  });

  it("期間由新到舊、互不重疊、相連到要求的起日，每段不超過銀行接受過的長度", () => {
    const periods = cathayHistoryPeriods("2019-01-01", "2025-12-11", 365);
    expect(periods[0]!.endDate).toBe("2025-12-10");
    expect(periods.at(-1)!.startDate).toBe("2019-01-01");
    for (const [index, period] of periods.entries()) {
      const days =
        (Date.parse(period.endDate) - Date.parse(period.startDate)) /
          86_400_000 +
        1;
      expect(days).toBeGreaterThan(0);
      expect(days).toBeLessThanOrEqual(365);
      const next = periods[index + 1];
      if (next)
        expect(Date.parse(period.startDate) - Date.parse(next.endDate)).toBe(
          86_400_000,
        );
    }
    expect(cathayHistoryPeriods("2025-12-11", "2025-12-11", 365)).toEqual([]);
  });

  it("重送的查詢只改起訖日與序號，不帶 cookie 等由瀏覽器管理的標頭", async () => {
    const { page, sent } = fakePage((query) =>
      success(query.content.queryFilters[0]!.endDate),
    );
    let seenHeaders: Record<string, string> = {};
    const recording = {
      evaluate: (async (...args: unknown[]) => {
        seenHeaders = args[2] as Record<string, string>;
        return (page.evaluate as (...a: unknown[]) => unknown)(...args);
      }) as never,
    };
    const result = await fetchCathayDepositHistory(
      recording,
      template,
      accountNumber,
      "2025-06-01",
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.content).toEqual({
      customerId: "synthetic-customer",
      queryFilters: [
        { accountNumber, startDate: "2025-06-01", endDate: "2025-12-10" },
      ],
    });
    expect(sent[0]!.functionSeqNo).toMatch(/^\d{14}[0-9a-f-]{36}$/);
    expect(sent[0]!.functionSeqNo).not.toBe(template.body.functionSeqNo);
    expect(seenHeaders).toEqual({
      authorization: "Bearer synthetic",
      "content-type": "application/json",
    });
    // 範本本身不被修改。
    expect(template.body.content.queryFilters[0]!.startDate).toBe("2025-12-11");
    expect(result.summary).toEqual({
      coveredFrom: "2025-06-01",
      requests: 1,
      rows: 1,
      maxRowsPerRequest: 1,
    });
  });

  it("銀行拒絕較早的期間時停在那裡，保留已取得的期間並記錄代碼", async () => {
    const { page, sent } = fakePage((query) =>
      query.content.queryFilters[0]!.endDate < "2025-01-01"
        ? { returnCode: "E9001", content: null }
        : success(query.content.queryFilters[0]!.endDate),
    );
    const result = await fetchCathayDepositHistory(
      page,
      template,
      accountNumber,
      "2019-01-01",
    );
    expect(sent).toHaveLength(2);
    expect(result.details).toHaveLength(1);
    expect(result.summary).toMatchObject({
      coveredFrom: "2024-12-11",
      requests: 2,
      stopReason: "return_code_E9001",
    });
  });

  it("銀行沒有照查詢期間回覆（例如固定回最近的資料）時不採用該段", async () => {
    const { page } = fakePage(() => success("2026-11-30"));
    const result = await fetchCathayDepositHistory(
      page,
      template,
      accountNumber,
      "2025-01-01",
    );
    expect(result.details).toEqual([]);
    expect(result.summary).toMatchObject({
      coveredFrom: "2025-12-11",
      stopReason: "rows_outside_period",
    });
  });

  it("查無交易的期間照常往前，直到要求的起日", async () => {
    const { page, sent } = fakePage(() => success(undefined));
    const result = await fetchCathayDepositHistory(
      page,
      template,
      accountNumber,
      "2024-01-01",
    );
    expect(
      sent.map((query) => query.content.queryFilters[0]!.startDate),
    ).toEqual(["2024-12-11", "2024-01-01"]);
    expect(result.summary).toEqual({
      coveredFrom: "2024-01-01",
      requests: 2,
      rows: 0,
      maxRowsPerRequest: 0,
    });
  });

  it("回補請求記住起日並驗證格式，結果保留涵蓋範圍與停止原因", async () => {
    const backfill = store();
    expect(() =>
      backfill.request("cathaybk", { historyFrom: "2019-02-30" }),
    ).toThrow();
    expect(() =>
      backfill.request("cathaybk", { historyFrom: "1999-12-31" }),
    ).toThrow();
    expect(isValidBackfillFrom("2999-01-01")).toBe(false);
    backfill.request("cathaybk", { historyFrom: "2019-01-01" });
    expect(await backfill.binding().pending("cathaybk")).toEqual({
      depositLookbackDays: 365,
      depositHistoryFrom: "2019-01-01",
    });
    await backfill.binding().complete("cathaybk", {
      depositTransactions: 900,
      earliestPostedDate: "2021-03-02",
      history: {
        coveredFrom: "2021-03-01",
        requests: 6,
        maxRowsPerRequest: 200,
        stopReason: "return_code_E9001",
      },
    });
    expect(backfill.status()[0]!.lastResult).toMatchObject({
      historyFrom: "2019-01-01",
      history: { coveredFrom: "2021-03-01", stopReason: "return_code_E9001" },
    });
  });
});
