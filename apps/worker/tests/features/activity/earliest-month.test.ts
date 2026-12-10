import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestD1 } from "../../helpers/d1";
import { findEarliestActivityMonth } from "../../../src/features/activity/repository";

// 資料皆為合成。預期依據：活動頁的月份以台灣日期歸屬（與 /api/bank、/api/invoices 的月份區間相同）。
describe("活動頁最早月份（隔離 D1）", () => {
  let harness: Awaited<ReturnType<typeof createTestD1>>;
  let db: D1Database;
  const stamp = "2026-10-15T00:00:00Z";

  beforeAll(async () => {
    harness = await createTestD1();
    db = harness.binding;
    await db
      .prepare(
        `INSERT INTO bank_accounts (id, connector_id, source_id, account_type, currency, created_at, updated_at)
         VALUES ('deposit-1', 'cathaybk', 'deposit-1', 'savings', 'TWD', ?, ?)`,
      )
      .bind(stamp, stamp)
      .run();
  });

  afterAll(async () => {
    await harness?.mf.dispose();
  });

  it("沒有任何資料時回傳 null，月份選單維持預設", async () => {
    expect(await findEarliestActivityMonth(db)).toBeNull();
  });

  it("取銀行交易與發票中最早的月份，發票以台灣日期歸屬", async () => {
    await db
      .prepare(
        `INSERT INTO bank_transactions (id, connector_id, account_id, source_id, posted_date, amount, currency, description, created_at, updated_at)
         VALUES ('tx-2019', 'cathaybk', 'deposit-1', 'tx-2019', '2019-03-05', -100, 'TWD', '合成交易', ?, ?)`,
      )
      .bind(stamp, stamp)
      .run();
    expect(await findEarliestActivityMonth(db)).toBe("2019-03");

    // UTC 2018-12-31 17:00 是台灣時間 2019-01-01，應歸在 2019-01 而不是 2018-12。
    await db
      .prepare(
        `INSERT INTO invoices (id, connector_id, source_id, invoice_date, seller_name, amount, created_at, updated_at)
         VALUES ('invoice-early', 'einvoice', 'invoice-early', '2018-12-31T17:00:00.000Z', '合成商店', 30, ?, ?)`,
      )
      .bind(stamp, stamp)
      .run();
    expect(await findEarliestActivityMonth(db)).toBe("2019-01");
  });
});
