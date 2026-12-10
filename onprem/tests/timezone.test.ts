// 上游是為 Cloudflare Workers 寫的，那裡的行程時區固定是 UTC；
// 部分日期處理（集保、電子發票）用了依賴行程時區的 Date 方法。
// 地端因此必須讓 Node.js 行程也跑在 UTC，使用者的時區只用於明確指定 timeZone 的計算。
import { afterAll, describe, expect, it } from "vitest";
import { normalizeTdccBankAuthorizedAt } from "../../apps/worker/src/sources/tdcc/protocol";
import { loadConfig } from "../src/config";
import { enforceUtcProcessTimezone } from "../src/platform/timezone";
import { startTestRuntime } from "./helpers/runtime";

const original = process.env.TZ;
afterAll(() => {
  if (original === undefined) delete process.env.TZ;
  else process.env.TZ = original;
});

describe("行程時區", () => {
  it("上游的日期處理以 UTC 行程為前提：在 Asia/Taipei 下會偏一天", () => {
    // 這個案例記錄的是「為什麼」：如果上游日後改成不依賴行程時區，這裡會失敗，
    // 屆時強制 UTC 就不再是必要條件（但仍然無害）。
    process.env.TZ = "Asia/Taipei";
    expect(normalizeTdccBankAuthorizedAt("01150713")).toBe("2026-07-12");
    process.env.TZ = "UTC";
    expect(normalizeTdccBankAuthorizedAt("01150713")).toBe("2026-07-13");
  });

  it("啟動時把行程時區固定為 UTC，不論環境變數怎麼設定", async () => {
    process.env.TZ = "Asia/Taipei";
    expect(new Date(2026, 0, 1).getTimezoneOffset()).toBe(-480);
    const started = await startTestRuntime();
    try {
      expect(process.env.TZ).toBe("UTC");
      expect(new Date(2026, 0, 1).getTimezoneOffset()).toBe(0);
      expect(normalizeTdccBankAuthorizedAt("01150713")).toBe("2026-07-13");
    } finally {
      await started.dispose();
    }
    process.env.TZ = "America/New_York";
    enforceUtcProcessTimezone();
    expect(new Date(2026, 0, 1).getTimezoneOffset()).toBe(0);
  });

  it("使用者的時區來自 ALLSET_TIMEZONE（舊的 TZ 仍可用），只影響備份時間", () => {
    expect(loadConfig({}).timezone).toBe("Asia/Taipei");
    expect(loadConfig({ TZ: "Asia/Tokyo" }).timezone).toBe("Asia/Tokyo");
    // 容器內 TZ 固定是 UTC，使用者的時區由 ALLSET_TIMEZONE 傳入。
    expect(
      loadConfig({ TZ: "UTC", ALLSET_TIMEZONE: "Europe/Berlin" }).timezone,
    ).toBe("Europe/Berlin");
    // 無效的時區名稱不會讓服務在排程時才出錯。
    expect(loadConfig({ ALLSET_TIMEZONE: "Not/AZone" }).timezone).toBe(
      "Asia/Taipei",
    );
  });
});
