// ALL SET 地端伺服器的進入點。
import { serve } from "@hono/node-server";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig } from "./config";
import { MigrationError } from "./d1/migrations";
import { installRedactedConsole, Redactor } from "./logging/redact";
import { enforceUtcProcessTimezone } from "./platform/timezone";
import { createRuntime, PendingMigrationsError } from "./runtime";
import {
  EncryptionKeyMismatchError,
  EncryptionKeyMissingError,
} from "./secrets";

declare const __ONPREM_BUILD_INFO__: Record<string, unknown> | undefined;

const build =
  typeof __ONPREM_BUILD_INFO__ === "undefined" ? {} : __ONPREM_BUILD_INFO__;

function isTruthy(value: string | undefined, fallback: boolean) {
  if (!value?.trim()) return fallback;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

async function main() {
  // 資料庫、備份與金鑰檔一律只有擁有者可以讀寫。
  process.umask(0o077);
  const redactor = new Redactor();
  installRedactedConsole(redactor);

  const bundleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const config = loadConfig(process.env, { bundleDirectory });
  // 行程一律跑在 UTC（上游以此為前提）；使用者的時區已經讀進 config.timezone。
  enforceUtcProcessTimezone();

  const runtime = await createRuntime(config, {
    redactor,
    autoMigrate: isTruthy(process.env.ALLSET_AUTO_MIGRATE, true),
    build,
  });

  const server = serve({
    fetch: (request: Request, env: unknown) =>
      runtime.handler(request, {
        remoteAddress: (env as { incoming?: IncomingMessage } | undefined)
          ?.incoming?.socket?.remoteAddress,
      }),
    hostname: config.host,
    port: config.port,
  });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });

  runtime.startBackground();

  console.info(
    JSON.stringify({
      event: "onprem_started",
      listen: `${config.host}:${config.port}`,
      build: {
        ...build,
        commit:
          typeof build.commit === "string"
            ? build.commit.slice(0, 12)
            : undefined,
      },
      ai: config.ai.provider,
      aiFinancialData: config.ai.allowFinancialData,
      browser: config.browser.enabled,
      browserSandbox: config.browser.sandbox,
      scheduler: config.scheduler.enabled,
      mcp: config.mcpEnabled,
      encryptionKeySource: runtime.encryptionKeySource,
    }),
  );
  if (config.browser.enabled && !config.browser.sandbox)
    console.warn(
      "[onprem] Chromium sandbox 已被停用（ALLSET_BROWSER_SANDBOX=false）。建議改用 compose.yaml 內附的 seccomp 設定並重新啟用。",
    );

  // 啟動後實際開一次瀏覽器：sandbox 或相依套件有問題時，現在就讓操作者知道，
  // 而不是等到第一次同步才失敗。結果不影響其他功能。
  void runtime.browser?.selfTest().then((result) => {
    if (result.ok) {
      console.info(JSON.stringify({ event: "onprem_browser_ready" }));
      return;
    }
    console.error(
      [
        "[onprem] 無法啟動 Chromium，需要瀏覽器的銀行連接器將無法同步。",
        `原因：${result.error}`,
        config.browser.sandbox
          ? "若訊息與 sandbox／namespace 有關：請確認以 compose.yaml 啟動（已套用 seccomp 設定）。主機不允許非特權 user namespace 時，請參考 onprem/docs/DEPLOYMENT.md「瀏覽器 sandbox」。"
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  });

  const setupToken = runtime.issueSetupTokenIfNeeded();
  if (setupToken) {
    // 直接寫到 stdout：這一行是給操作者看的，不經過日誌遮蔽。
    process.stdout.write(
      [
        "",
        "================================================================",
        " ALL SET 首次設定",
        ` 請開啟 ${config.publicUrl?.origin ?? `http://localhost:${config.port}`}/onprem/setup 建立管理員帳號`,
        " （若在 .env 改過 ALLSET_PORT，請改用該 port）。",
        ` 設定權杖：${setupToken}`,
        " （建立帳號後即失效；重新啟動會產生新的權杖）",
        "================================================================",
        "",
      ].join("\n"),
    );
  }

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.info(JSON.stringify({ event: "onprem_stopping", signal }));
    const force = setTimeout(() => {
      console.error("[onprem] graceful shutdown timed out; exiting.");
      process.exit(1);
    }, config.shutdownGraceMs + 20_000);
    force.unref();
    void (async () => {
      // 先停止接收新連線，再等背景工作收尾。
      server.close();
      (
        server as { closeIdleConnections?: () => void }
      ).closeIdleConnections?.();
      await runtime.stop();
      console.info(JSON.stringify({ event: "onprem_stopped" }));
      process.exit(0);
    })().catch((error: unknown) => {
      console.error("[onprem] shutdown failed:", error);
      process.exit(1);
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  process.on("unhandledRejection", (reason) => {
    console.error("[onprem] unhandled rejection:", reason);
  });
  process.on("uncaughtException", (error) => {
    console.error("[onprem] uncaught exception:", error);
    shutdown("uncaughtException");
  });
}

main().catch((error: unknown) => {
  // 這些是操作者需要直接看到的設定問題，訊息本身不含機密。
  if (
    error instanceof ConfigError ||
    error instanceof EncryptionKeyMissingError ||
    error instanceof EncryptionKeyMismatchError ||
    error instanceof PendingMigrationsError ||
    error instanceof MigrationError
  ) {
    process.stderr.write(`\n[ALL SET] 無法啟動：\n${error.message}\n\n`);
  } else {
    console.error("[onprem] failed to start:", error);
  }
  process.exit(1);
});
