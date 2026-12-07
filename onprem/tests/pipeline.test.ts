// 端到端：HTTP → 持久化 Queue → 上游 Worker 的 queue handler → 本機 D1。
// 銀行端以 mock 取代（手法與上游 tests/sources/megabank/sync.test.ts 相同），
// 其餘全部是地端 Runtime 的真實元件。這不是真實銀行連線的驗證。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ createMegabankConnector: vi.fn() }));

vi.mock("../../apps/worker/src/sources/megabank/mobile-api", async () => {
  const actual = await vi.importActual<
    typeof import("../../apps/worker/src/sources/megabank/mobile-api")
  >("../../apps/worker/src/sources/megabank/mobile-api");
  return { ...actual, createMegabankConnector: mocks.createMegabankConnector };
});

import {
  setUpAdministrator,
  startTestRuntime,
  type TestClient,
} from "./helpers/runtime";

type Started = Awaited<ReturnType<typeof startTestRuntime>>;

const NOW = new Date().toISOString();
const TODAY = NOW.slice(0, 10);
const ACCOUNT = "bank:megabank:2345:abcdef:TWD";

/** 完全虛構的同步結果。 */
function syntheticSyncResult() {
  return {
    records: [],
    bankAccounts: [
      {
        sourceId: ACCOUNT,
        institutionName: "兆豐銀行",
        accountName: "兆豐活存",
        accountType: "savings" as const,
        currency: "TWD",
      },
    ],
    bankBalanceSnapshots: [
      {
        accountId: ACCOUNT,
        sourceId: `${ACCOUNT}:${NOW}`,
        balance: 50_000,
        currency: "TWD",
        asOfAt: NOW,
      },
    ],
    bankTransactions: [
      {
        sourceId: "megabank:deposit:tx:synthetic-1",
        amount: -1000,
        description: "合成扣款",
      },
      {
        sourceId: "megabank:deposit:tx:synthetic-2",
        amount: 32_000,
        description: "合成薪資",
      },
    ].map((row) => ({
      accountId: ACCOUNT,
      postedDate: TODAY,
      authorizedAt: TODAY,
      currency: "TWD",
      status: "posted" as const,
      ...row,
    })),
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 20_000) {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs)
      throw new Error("Timed out waiting for the queue to settle.");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("同步管線（mock 銀行）", () => {
  let started: Started;
  let client: TestClient;

  beforeEach(async () => {
    vi.clearAllMocks();
    started = await startTestRuntime();
    client = await setUpAdministrator(started.runtime);
    const saved = await client.json(
      "/api/connectors/megabank/settings",
      "PUT",
      {
        config: {
          userId: "A123456789",
          account: "syntheticacct",
          password: "synthetic-password",
        },
      },
    );
    expect(saved.status).toBe(200);
  });
  afterEach(() => started.dispose());

  const queueIdle = () => {
    const stats = started.runtime.queue.stats();
    return stats.pending === 0;
  };

  it("手動同步經 Queue 背景執行，交易正確寫入本機資料庫", async () => {
    mocks.createMegabankConnector.mockReturnValue({
      sync: vi.fn().mockResolvedValue(syntheticSyncResult()),
    });
    const { runtime } = started;
    runtime.queue.start(async (batch) => {
      // 與 runtime.startBackground() 相同的 consumer，但不啟動排程計時器。
      const { default: worker } = await import("../../apps/worker/src/index");
      await (
        worker.queue as (b: unknown, e: unknown, c: unknown) => Promise<void>
      )(batch, runtime.env, { waitUntil() {}, passThroughOnException() {} });
    });

    const response = await client.request("/api/connectors/megabank/sync", {
      method: "POST",
    });
    expect(response.status).toBeLessThan(300);
    // 訊息已持久化在平台資料庫。
    await waitFor(queueIdle);
    await waitFor(
      () =>
        (
          runtime.appSqlite
            .prepare(
              "SELECT COUNT(*) AS c FROM bank_transactions WHERE connector_id = 'megabank'",
            )
            .get() as { c: number }
        ).c === 2,
    );

    const rows = runtime.appSqlite
      .prepare(
        "SELECT source_id, amount, description FROM bank_transactions WHERE connector_id = 'megabank' ORDER BY source_id",
      )
      .all();
    expect(rows).toEqual([
      {
        source_id: "megabank:deposit:tx:synthetic-1",
        amount: -1000,
        description: "合成扣款",
      },
      {
        source_id: "megabank:deposit:tx:synthetic-2",
        amount: 32_000,
        description: "合成薪資",
      },
    ]);
    expect(
      runtime.appSqlite
        .prepare("SELECT balance FROM bank_balance_snapshots")
        .all(),
    ).toEqual([{ balance: 50_000 }]);
    const job = runtime.appSqlite
      .prepare(
        "SELECT last_status, locked_by FROM sync_jobs WHERE connector_id = 'megabank'",
      )
      .get() as { last_status: string; locked_by: string | null };
    expect(job).toEqual({ last_status: "success", locked_by: null });
    expect(runtime.queue.stats().deadLetters).toBe(0);

    // 前端 API 讀得到同步後的資料。
    const summary = (await (await client.request("/api/summary")).json()) as {
      bankAccountCount: number;
      totalBankBalance: number;
    };
    expect(summary).toMatchObject({
      bankAccountCount: 1,
      totalBankBalance: 50_000,
    });

    // 連接器收到的是解密後的設定；資料庫內仍是密文。
    const config =
      mocks.createMegabankConnector.mock.results[0]!.value.sync.mock
        .calls[0]![0];
    expect(config).toMatchObject({
      userId: "A123456789",
      password: "synthetic-password",
    });
    const stored = runtime.appSqlite
      .prepare("SELECT encrypted_config FROM connector_settings")
      .get() as { encrypted_config: string };
    expect(stored.encrypted_config).not.toContain("synthetic-password");
  });

  it("連接器失敗時記錄為失敗並釋放同步鎖，錯誤訊息不含憑證", async () => {
    mocks.createMegabankConnector.mockReturnValue({
      sync: vi
        .fn()
        .mockRejectedValue(new Error("upstream bank returned HTTP 500")),
    });
    const logged: string[] = [];
    const spies = (["error", "warn", "info", "log"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...values: unknown[]) => {
        logged.push(
          values
            .map((value) =>
              value instanceof Error ? value.stack : JSON.stringify(value),
            )
            .join(" "),
        );
      }),
    );
    const { runtime } = started;
    runtime.queue.start(async (batch) => {
      const { default: worker } = await import("../../apps/worker/src/index");
      await (
        worker.queue as (b: unknown, e: unknown, c: unknown) => Promise<void>
      )(batch, runtime.env, { waitUntil() {}, passThroughOnException() {} });
    });
    try {
      await client.request("/api/connectors/megabank/sync", { method: "POST" });
      await waitFor(queueIdle);
      await waitFor(() => {
        const job = runtime.appSqlite
          .prepare(
            "SELECT last_status FROM sync_jobs WHERE connector_id = 'megabank'",
          )
          .get() as { last_status: string | null };
        return job.last_status === "failed";
      });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const job = runtime.appSqlite
      .prepare(
        "SELECT last_status, locked_by, last_error FROM sync_jobs WHERE connector_id = 'megabank'",
      )
      .get() as {
      last_status: string;
      locked_by: string | null;
      last_error: string | null;
    };
    expect(job.last_status).toBe("failed");
    expect(job.locked_by).toBeNull();
    expect(
      runtime.appSqlite
        .prepare("SELECT COUNT(*) AS c FROM bank_transactions")
        .get(),
    ).toEqual({ c: 0 });
    expect(logged.join("\n")).not.toContain("synthetic-password");
    expect(job.last_error ?? "").not.toContain("synthetic-password");
  });

  it("排程 tick 會復原並派送工作，沒有到期工作時 Queue 自行清空", async () => {
    const { runtime } = started;
    runtime.startBackground();
    await runtime.runScheduled(Date.now());
    await waitFor(queueIdle);
    expect(runtime.queue.stats()).toMatchObject({ pending: 0, deadLetters: 0 });
    // AI 停用（預設）不影響核心 API。
    expect(runtime.config.ai.provider).toBe("disabled");
    expect((await client.request("/api/summary")).status).toBe(200);
    expect((await client.request("/api/sync/schedules")).status).toBeLessThan(
      500,
    );
  });
});
