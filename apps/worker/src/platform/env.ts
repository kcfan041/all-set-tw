import type { ConnectorId } from "@taiwan-fin-hub/shared";

export type SyncQueueMessage =
  | { type: "run-next-scheduled-sync" }
  | { type: "run-einvoice-chunk"; runId: string }
  | { type: "run-tdcc-chunk"; runId: string }
  | { type: "run-manual-sync"; runId: string }
  | { type: "run-ai-classification" };

export interface Env {
  DB: D1Database;
  SYNC_QUEUE: Queue<SyncQueueMessage>;
  ASSETS: Fetcher;
  BROWSER: Fetcher;
  AI: Ai;
  MEGABANK_EGRESS: DurableObjectNamespace;
  FUBON_EGRESS: DurableObjectNamespace;
  CRYPTO_BROWSER_EGRESS: DurableObjectNamespace;
  CONFIG_ENCRYPTION_KEY?: string;
  GENERATED_CONFIG_ENCRYPTION_KEY?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  TEAM_DOMAIN?: string;
  POLICY_AUD?: string;
  POLICY_AUDS?: string;
  DEMO_MODE?: string | boolean;
  LOCAL_DEV_MODE?: string | boolean;
  CTBC_API_RELAY_URL?: string;
  CTBC_API_RELAY_TOKEN?: string;
  /** 地端部署由主機層提供的身分驗證；有值時取代 Cloudflare Access JWT 驗證。 */
  ONPREM_AUTH?: {
    verify(
      request: Request,
    ): Promise<{ ok: true; email?: string } | { ok: false; message: string }>;
  };
  /**
   * 地端部署的一次性歷史回補請求。沒有這個 binding（Cloudflare 部署）或沒有待處理的請求時，
   * connector 維持固定的同步回溯範圍。
   */
  ONPREM_BACKFILL?: {
    pending(
      connectorId: ConnectorId,
    ): Promise<
      { depositLookbackDays: number; depositHistoryFrom?: string } | undefined
    >;
    complete(
      connectorId: ConnectorId,
      summary: {
        depositTransactions: number;
        earliestPostedDate?: string;
        /** 有要求更早的起日時：各帳戶中完整取得的最晚起日、查詢次數與提前停止的原因。 */
        history?: {
          coveredFrom: string;
          requests: number;
          maxRowsPerRequest: number;
          stopReason?: string;
        };
      },
    ): Promise<void>;
  };
}

export type Variables = {
  connectorId: ConnectorId;
  /** Access 驗證後的登入 email；Demo、本機略過登入或 service token 時沒有值。 */
  accessEmail?: string;
};

export type AppBindings = {
  Bindings: Env;
  Variables: Variables;
};
