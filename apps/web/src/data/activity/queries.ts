import type { ActivityItem } from "@taiwan-fin-hub/shared";
import { infiniteQueryOptions, queryOptions } from "@tanstack/svelte-query";
import type { ApiClient } from "@/shared/api/client";
import type { BankData } from "@/data/bank/types";
import type { InvoiceSummaryRow } from "@/data/invoices/types";
import type { InvestmentTransactionRow } from "@/data/investments/types";

export interface ActivitySearchPage {
  items: ActivityItem[];
  bank: BankData;
  invoices: InvoiceSummaryRow[];
  trades: InvestmentTransactionRow[];
  nextCursor: string | null;
}

export function activitySearchQuery(
  getApi: () => ApiClient,
  q: string,
  from = "",
  to = "",
  source = "all",
  flow = "all",
  category = "",
) {
  return infiniteQueryOptions({
    queryKey: ["bank", "activity-search", q, from, to, source, flow, category],
    enabled: Boolean(q.trim()) && (!from || !to || from <= to),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ q, source, flow });
      if (category) params.set("category", category);
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      if (pageParam) params.set("cursor", pageParam);
      return getApi().get<ActivitySearchPage>(`/api/activity/search?${params}`);
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
}

/**
 * 最早有活動資料的月份。key 以 `bank` 開頭，同步或手動記錄使銀行資料失效時會一起更新。
 */
export const activityEarliestMonthQuery = (getApi: () => ApiClient) =>
  queryOptions({
    queryKey: ["bank", "activity-earliest-month"] as const,
    queryFn: () =>
      getApi().get<{ month: string | null }>("/api/activity/earliest-month"),
  });
