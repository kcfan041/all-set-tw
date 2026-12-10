import {
  createDrizzle,
  bankAccounts,
  bankTransactions,
  invoiceMatchingRules,
  invoiceTransactionPreferences,
  invoices,
} from "../../db";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  MANUAL_INVOICE_MATCH_MAX_DAYS,
  MANUAL_INVOICE_MATCH_MAX_EARLY_DAYS,
  type InvoiceMatchingRule,
} from "@taiwan-fin-hub/shared";
import { invoiceDayInRange } from "../invoices/repository";
import type { MonthDateRange } from "../../platform/month-range";

const bankTx = alias(bankTransactions, "bank_tx");
const account = alias(bankAccounts, "account");

export type InvoiceTransactionPreferenceRow = {
  invoiceId: string;
  transactionId: string | null;
  decision: "linked" | "separate";
  createdAt: string;
  updatedAt: string;
};

export type MappingInvoiceRow = {
  id: string;
  invoiceDate: string;
};

export type MappingTransactionRow = {
  id: string;
  postedDate: string | null;
  authorizedAt: string | null;
  amount: number;
  currency: string;
  accountType: string | null;
};

export async function listInvoiceTransactionPreferences(
  db: D1Database,
  range?: MonthDateRange,
) {
  const drizzle = createDrizzle(db);
  return drizzle
    .select({
      invoiceId: invoiceTransactionPreferences.invoiceId,
      transactionId: invoiceTransactionPreferences.transactionId,
      decision: sql<
        "linked" | "separate"
      >`${invoiceTransactionPreferences.decision}`,
      createdAt: invoiceTransactionPreferences.createdAt,
      updatedAt: invoiceTransactionPreferences.updatedAt,
    })
    .from(invoiceTransactionPreferences)
    .where(
      and(
        // A linked transaction is at most MANUAL_INVOICE_MATCH_MAX_EARLY_DAYS
        // before and MANUAL_INVOICE_MATCH_MAX_DAYS after its invoice date. A
        // page needs the decisions for invoices that far around its range, or
        // a transaction already linked to an earlier invoice is matched again.
        range
          ? inArray(
              invoiceTransactionPreferences.invoiceId,
              drizzle
                .select({ id: invoices.id })
                .from(invoices)
                .where(
                  invoiceDayInRange({
                    from: shiftDate(range.from, -MANUAL_INVOICE_MATCH_MAX_DAYS),
                    to: shiftDate(
                      range.to,
                      MANUAL_INVOICE_MATCH_MAX_EARLY_DAYS,
                    ),
                  }),
                ),
            )
          : undefined,
        notExists(
          drizzle
            .select({ id: bankTx.id })
            .from(bankTx)
            .where(
              and(
                eq(bankTx.id, invoiceTransactionPreferences.transactionId),
                eq(bankTx.status, "pending"),
                isNotNull(bankTx.matchedTransactionId),
              ),
            ),
        ),
      ),
    )
    .orderBy(
      desc(invoiceTransactionPreferences.updatedAt),
      asc(invoiceTransactionPreferences.invoiceId),
    )
    .all();
}

function shiftDate(date: string, days: number) {
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

export async function findMappingInvoice(db: D1Database, invoiceId: string) {
  return (
    (await createDrizzle(db)
      .select({
        id: invoices.id,
        invoiceDate: invoices.invoiceDate,
        amount: invoices.amount,
        sellerName: invoices.sellerName,
      })
      .from(invoices)
      .where(eq(invoices.id, invoiceId))
      .get()) ?? null
  );
}

export async function findMappingTransaction(
  db: D1Database,
  transactionId: string,
) {
  return (
    (await createDrizzle(db)
      .select({
        id: bankTx.id,
        postedDate: bankTx.postedDate,
        authorizedAt: bankTx.authorizedAt,
        amount: bankTx.amount,
        description: bankTx.description,
        counterparty: bankTx.counterparty,
        currency: bankTx.currency,
        accountType: account.accountType,
      })
      .from(bankTx)
      .innerJoin(account, eq(account.id, bankTx.accountId))
      .where(
        and(
          eq(bankTx.id, transactionId),
          or(ne(bankTx.status, "pending"), isNull(bankTx.matchedTransactionId)),
        ),
      )
      .get()) ?? null
  );
}

export async function findLinkedInvoiceId(
  db: D1Database,
  transactionId: string,
) {
  const row = await createDrizzle(db)
    .select({
      invoiceId: invoiceTransactionPreferences.invoiceId,
    })
    .from(invoiceTransactionPreferences)
    .where(
      and(
        eq(invoiceTransactionPreferences.transactionId, transactionId),
        eq(invoiceTransactionPreferences.decision, "linked"),
      ),
    )
    .get();
  return row?.invoiceId;
}

export async function upsertInvoiceTransactionPreference(
  db: D1Database,
  input: {
    invoiceId: string;
    transactionId: string | null;
    decision: "linked" | "separate";
    now: string;
  },
  rule?: Omit<InvoiceMatchingRule, "id">,
) {
  const drizzle = createDrizzle(db);
  const preference = drizzle
    .insert(invoiceTransactionPreferences)
    .values({
      invoiceId: input.invoiceId,
      transactionId: input.transactionId,
      decision: input.decision,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .onConflictDoUpdate({
      target: invoiceTransactionPreferences.invoiceId,
      set: {
        transactionId: input.transactionId,
        decision: input.decision,
        updatedAt: input.now,
      },
    });
  if (rule) {
    await drizzle.batch([
      preference,
      drizzle
        .insert(invoiceMatchingRules)
        .values({ id: crypto.randomUUID(), ...rule })
        .onConflictDoNothing({
          target: [
            invoiceMatchingRules.sellerName,
            invoiceMatchingRules.summaryPrefix,
          ],
        }),
    ]);
  } else {
    await preference.run();
  }
}

export function listInvoiceMatchingRules(db: D1Database) {
  return createDrizzle(db)
    .select()
    .from(invoiceMatchingRules)
    .orderBy(
      invoiceMatchingRules.sellerName,
      invoiceMatchingRules.summaryPrefix,
    )
    .all();
}

export function deleteInvoiceMatchingRule(db: D1Database, id: string) {
  return createDrizzle(db)
    .delete(invoiceMatchingRules)
    .where(eq(invoiceMatchingRules.id, id))
    .run();
}

const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * 活動頁能往回瀏覽到的最早月份（`YYYY-MM`，台灣日期）：銀行與信用卡交易、發票、投資成交中
 * 最早的一筆。日期的算法與各自的月份區間查詢相同；沒有資料或日期無法辨識時為 null。
 */
export async function findEarliestActivityMonth(db: D1Database) {
  const row = await db
    .prepare(
      `SELECT MIN(day) AS day FROM (
         SELECT MIN(CASE WHEN length(authorized_at) > 10
           THEN COALESCE(date(authorized_at, '+8 hours'), substr(authorized_at, 1, 10))
           ELSE substr(COALESCE(authorized_at, posted_date), 1, 10) END) AS day
         FROM bank_transactions
         UNION ALL
         SELECT MIN(CASE WHEN length(invoice_date) > 10
           THEN COALESCE(date(invoice_date, '+8 hours'), substr(invoice_date, 1, 10))
           ELSE invoice_date END) AS day
         FROM invoices
         UNION ALL
         SELECT MIN(effective_date) AS day FROM investment_transactions
       ) WHERE day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-*'`,
    )
    .first<{ day: string | null }>();
  const month = row?.day?.slice(0, 7);
  return month && MONTH_KEY.test(month) ? month : null;
}
