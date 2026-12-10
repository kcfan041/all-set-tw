// 地端歷史回補：把「近 1 年」以前的臺幣存款明細分段補回來。
//
// 網銀的自訂日期怎麼操作沒有依據，所以不操作日期選擇器：以頁面自己送出的「近 1 年」查詢為範本，
// 只改起訖日後在同一頁面、同一登入狀態下重送。每段的長度不超過銀行已接受的那次查詢。
// 任何一段不符預期就停在那裡，已取得的較新期間照常寫入；不猜測、不重試。
// 銀行的單次期間上限、最早可查日期與筆數上限都未以文件確認，結果要由帳戶持有人對照網銀。
import type { Page } from "@cloudflare/puppeteer";
import {
  parseCathayDepositTransactions,
  type CathayDepositTransaction,
} from "./protocol";

export type CathayDepositQueryTemplate = {
  url: string;
  headers: Record<string, string>;
  body: unknown;
};

export type CathayDepositPeriod = { startDate: string; endDate: string };

export type CathayDepositHistorySummary = {
  /** 已完整取得的最早日期；沒有任何一段成功時是「近 1 年」查詢的起日。 */
  coveredFrom: string;
  requests: number;
  rows: number;
  /** 單次查詢的最多筆數；每段都剛好是同一個整數時，可能被銀行截斷。 */
  maxRowsPerRequest: number;
  /** 提前停止的原因代碼；到達要求的起日時沒有值。 */
  stopReason?: string;
};

const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** 銀行以帳務日篩選、明細另有交易日時，兩者可能差幾天；超過這個天數視為銀行沒有照查詢期間回覆。 */
const ROW_DATE_TOLERANCE_DAYS = 31;
const MAX_PERIODS = 40;
const REQUEST_GAP_MS = 500;

function toTime(date: string) {
  return Date.parse(`${date}T00:00:00.000Z`);
}

function addDays(date: string, days: number) {
  return new Date(toTime(date) + days * DAY_MS).toISOString().slice(0, 10);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function queryFilter(body: unknown) {
  if (!isRecord(body) || !isRecord(body.content)) return undefined;
  const filters = body.content.queryFilters;
  if (!Array.isArray(filters) || filters.length !== 1) return undefined;
  const filter: unknown = filters[0];
  return isRecord(filter) ? filter : undefined;
}

/** 範本查詢的起訖日；格式不如預期時為 undefined。 */
export function cathayQueryPeriod(
  body: unknown,
): CathayDepositPeriod | undefined {
  const filter = queryFilter(body);
  const { startDate, endDate } = filter ?? {};
  if (
    typeof startDate !== "string" ||
    typeof endDate !== "string" ||
    !DATE.test(startDate) ||
    !DATE.test(endDate) ||
    startDate > endDate
  )
    return undefined;
  return { startDate, endDate };
}

/**
 * `from` 到 `before` 前一天之間的查詢期間，由新到舊、互不重疊、以整日為界，
 * 每段不超過 `spanDays` 天。
 */
export function cathayHistoryPeriods(
  from: string,
  before: string,
  spanDays: number,
): CathayDepositPeriod[] {
  const periods: CathayDepositPeriod[] = [];
  let endDate = addDays(before, -1);
  while (endDate >= from && periods.length < MAX_PERIODS) {
    const earliest = addDays(endDate, -(spanDays - 1));
    const startDate = earliest < from ? from : earliest;
    periods.push({ startDate, endDate });
    endDate = addDays(startDate, -1);
  }
  return periods;
}

/** 以範本產生另一個期間的查詢：只改起訖日，並比照官方前端換新的 functionSeqNo。 */
export function buildCathayHistoryQuery(
  body: unknown,
  period: CathayDepositPeriod,
  now = new Date(),
): unknown {
  const query: unknown = structuredClone(body);
  const filter = queryFilter(query);
  if (!filter) throw new Error("Cathay deposit query template is invalid.");
  filter.startDate = period.startDate;
  filter.endDate = period.endDate;
  if (
    isRecord(query) &&
    typeof query.functionSeqNo === "string" &&
    /^\d{14}[0-9a-fA-F-]{36}$/.test(query.functionSeqNo)
  ) {
    // 官方前端的格式：台灣時間 YYYYMMDDHHmmss 加一個 UUID。
    const stamp = new Date(now.getTime() + 8 * 3_600_000)
      .toISOString()
      .replace(/\D/g, "")
      .slice(0, 14);
    query.functionSeqNo = `${stamp}${crypto.randomUUID()}`;
  }
  return query;
}

/** 重送時可以由頁面程式設定的標頭；其餘（cookie、來源、長度等）由瀏覽器自己帶。 */
export function replayableCathayHeaders(headers: Record<string, string>) {
  const blocked =
    /^(?::|sec-|proxy-)|^(?:accept-encoding|connection|content-length|cookie|host|origin|referer|user-agent|te|upgrade|via|priority)$/i;
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !blocked.test(name)),
  );
}

function rowDate(row: CathayDepositTransaction) {
  const value = (row.accountDate ?? row.txnDateTime ?? "")
    .trim()
    .replace(/\//g, "-")
    .slice(0, 10);
  return DATE.test(value) ? value : undefined;
}

/** 回覆的每一筆都落在查詢期間附近，才能確定銀行照我們送出的起訖日查詢。 */
export function cathayRowsMatchPeriod(
  rows: CathayDepositTransaction[],
  period: CathayDepositPeriod,
) {
  const earliest = addDays(period.startDate, -ROW_DATE_TOLERANCE_DAYS);
  const latest = addDays(period.endDate, ROW_DATE_TOLERANCE_DAYS);
  return rows.every((row) => {
    const date = rowDate(row);
    return date !== undefined && date >= earliest && date <= latest;
  });
}

type Reply = { status: number; text: string } | null;

function readReply(
  reply: Reply,
  accountNumber: string,
  period: CathayDepositPeriod,
): { rows: CathayDepositTransaction[] } | { stopReason: string } {
  if (!reply) return { stopReason: "request_failed" };
  if (reply.status !== 200) return { stopReason: `http_${reply.status}` };
  let data: unknown;
  try {
    data = JSON.parse(reply.text);
  } catch {
    return { stopReason: "invalid_response" };
  }
  if (isRecord(data) && data.returnCode !== "0000") {
    const code = data.returnCode;
    return {
      stopReason:
        typeof code === "string" && /^[A-Za-z0-9_]{1,12}$/.test(code)
          ? `return_code_${code}`
          : "return_code_unknown",
    };
  }
  let rows: CathayDepositTransaction[];
  try {
    rows = parseCathayDepositTransactions(data, accountNumber);
  } catch {
    return { stopReason: "query_failed_or_unrecognized" };
  }
  if (!cathayRowsMatchPeriod(rows, period))
    return { stopReason: "rows_outside_period" };
  return { rows };
}

export async function fetchCathayDepositHistory(
  page: Pick<Page, "evaluate">,
  template: CathayDepositQueryTemplate,
  accountNumber: string,
  from: string,
): Promise<{
  details: CathayDepositTransaction[];
  summary: CathayDepositHistorySummary;
}> {
  const details: CathayDepositTransaction[] = [];
  const observed = cathayQueryPeriod(template.body);
  if (!observed || !DATE.test(from))
    return {
      details,
      summary: {
        coveredFrom: observed?.startDate ?? "",
        requests: 0,
        rows: 0,
        maxRowsPerRequest: 0,
        stopReason: "invalid_template",
      },
    };
  const spanDays =
    (toTime(observed.endDate) - toTime(observed.startDate)) / DAY_MS + 1;
  const summary: CathayDepositHistorySummary = {
    coveredFrom: observed.startDate,
    requests: 0,
    rows: 0,
    maxRowsPerRequest: 0,
  };
  const headers = replayableCathayHeaders(template.headers);
  for (const period of cathayHistoryPeriods(
    from,
    observed.startDate,
    spanDays,
  )) {
    const body = JSON.stringify(buildCathayHistoryQuery(template.body, period));
    const reply = (await page.evaluate(
      async (url: string, headers: Record<string, string>, body: string) => {
        try {
          const response = await fetch(url, {
            method: "POST",
            credentials: "include",
            headers,
            body,
          });
          return { status: response.status, text: await response.text() };
        } catch {
          return null;
        }
      },
      template.url,
      headers,
      body,
    )) as Reply;
    summary.requests += 1;
    const result = readReply(reply, accountNumber, period);
    console.log(
      JSON.stringify({
        event: "cathaybk_deposit_history",
        startDate: period.startDate,
        endDate: period.endDate,
        rows: "rows" in result ? result.rows.length : undefined,
        stopReason: "stopReason" in result ? result.stopReason : undefined,
      }),
    );
    if ("stopReason" in result) {
      summary.stopReason = result.stopReason;
      break;
    }
    details.push(...result.rows);
    summary.rows += result.rows.length;
    summary.maxRowsPerRequest = Math.max(
      summary.maxRowsPerRequest,
      result.rows.length,
    );
    summary.coveredFrom = period.startDate;
    await new Promise((resolve) => setTimeout(resolve, REQUEST_GAP_MS));
  }
  return { details, summary };
}
