// 金鑰管理、備份還原、日誌遮蔽、Durable Object 與靜態檔的測試。
import Database from "better-sqlite3";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  decryptJson,
  encryptJson,
} from "../../apps/worker/src/platform/crypto";
import { createFubonStaticCache } from "../../apps/worker/src/platform/fubon-egress";
import { MegabankEgress } from "../../apps/worker/src/platform/megabank-egress-object";
import {
  BackupVerificationError,
  createBackup,
  listBackups,
  pruneAutomaticBackups,
  restoreBackup,
  verifyBackup,
} from "../src/backup";
import { openSqliteDatabase } from "../src/d1/database";
import { applyMigrations } from "../src/d1/migrations";
import { Redactor } from "../src/logging/redact";
import { createAssetsBinding } from "../src/platform/assets";
import { LocalDurableObjectNamespace } from "../src/platform/durable-objects";
import { initializePlatformDatabase } from "../src/platform/platform-db";
import { loadConfig } from "../src/config";
import { createRuntime } from "../src/runtime";
import {
  EncryptionKeyMismatchError,
  EncryptionKeyMissingError,
  generateVapidKeys,
  resolveEncryptionKey,
  resolveVapidKeys,
} from "../src/secrets";
import {
  MIGRATIONS_DIRECTORY,
  setUpAdministrator,
  startTestRuntime,
  temporaryDirectory,
  testEnvironment,
} from "./helpers/runtime";

describe("加密金鑰", () => {
  let temporary: ReturnType<typeof temporaryDirectory>;
  let app: ReturnType<typeof openSqliteDatabase>;
  let secrets: string;

  beforeEach(() => {
    temporary = temporaryDirectory();
    secrets = path.join(temporary.directory, "secrets");
    app = openSqliteDatabase(path.join(temporary.directory, "app.sqlite"));
    applyMigrations(app, MIGRATIONS_DIRECTORY);
  });
  afterEach(() => {
    app.close();
    temporary.remove();
  });

  const storeEncryptedSettings = async (key: string) => {
    app
      .prepare(
        "INSERT INTO connector_settings (id, connector_id, encrypted_config, created_at, updated_at) VALUES ('s1', 'esun', ?, '2026-01-01', '2026-01-01')",
      )
      .run(
        await encryptJson(
          { userId: "fake-user", password: "fake-password" },
          key,
        ),
      );
  };

  it("第一次啟動產生隨機金鑰，之後每次啟動讀到同一把", () => {
    const first = resolveEncryptionKey({}, secrets, app);
    expect(first.source).toBe("generated");
    expect(first.key).toMatch(/^[0-9a-f]{64}$/);
    const second = resolveEncryptionKey({}, secrets, app);
    expect(second).toEqual({ key: first.key, source: "file" });

    const other = temporaryDirectory();
    try {
      // 沒有內建預設值：不同的部署得到不同的金鑰。
      expect(
        resolveEncryptionKey({}, path.join(other.directory, "s"), app).key,
      ).not.toBe(first.key);
    } finally {
      other.remove();
    }
  });

  it("金鑰與上游的加密格式相容，可解開既有的連線設定", async () => {
    const { key } = resolveEncryptionKey({}, secrets, app);
    await storeEncryptedSettings(key);
    const row = app
      .prepare("SELECT encrypted_config FROM connector_settings")
      .get() as { encrypted_config: string };
    expect(row.encrypted_config).not.toContain("fake-password");
    expect(
      await decryptJson(
        row.encrypted_config,
        resolveEncryptionKey({}, secrets, app).key,
      ),
    ).toEqual({
      userId: "fake-user",
      password: "fake-password",
    });
  });

  it("資料庫已有加密資料但金鑰遺失時拒絕啟動，不會產生新金鑰", async () => {
    await storeEncryptedSettings("an-old-key-that-is-no-longer-available");
    expect(() => resolveEncryptionKey({}, secrets, app)).toThrow(
      EncryptionKeyMissingError,
    );
    expect(existsSync(path.join(secrets, "config-encryption-key"))).toBe(false);
    // 由環境變數或 Docker secret 檔案提供原金鑰即可恢復。
    const keyFile = path.join(temporary.directory, "restored-key");
    writeFileSync(keyFile, "an-old-key-that-is-no-longer-available\n");
    expect(
      resolveEncryptionKey(
        { CONFIG_ENCRYPTION_KEY_FILE: keyFile },
        secrets,
        app,
      ),
    ).toEqual({
      key: "an-old-key-that-is-no-longer-available",
      source: "environment",
    });
    expect(
      resolveEncryptionKey(
        {
          CONFIG_ENCRYPTION_KEY: "auto",
          GENERATED_CONFIG_ENCRYPTION_KEY: "f".repeat(64),
        },
        secrets,
        app,
      ).key,
    ).toBe("f".repeat(64));
  });

  it("金鑰確定遺失時，只有明確同意才會改用新金鑰", async () => {
    await storeEncryptedSettings("an-old-key-that-is-no-longer-available");
    expect(() =>
      resolveEncryptionKey(
        { ALLSET_ACCEPT_NEW_ENCRYPTION_KEY: "false" },
        secrets,
        app,
      ),
    ).toThrow(EncryptionKeyMissingError);
    const accepted = resolveEncryptionKey(
      { ALLSET_ACCEPT_NEW_ENCRYPTION_KEY: "true" },
      secrets,
      app,
    );
    expect(accepted.source).toBe("generated");
    expect(accepted.key).not.toBe("an-old-key-that-is-no-longer-available");
    // 新金鑰已保存；之後不帶旗標也能啟動。
    expect(resolveEncryptionKey({}, secrets, app).key).toBe(accepted.key);
  });

  it("拒絕過短的金鑰", () => {
    expect(() =>
      resolveEncryptionKey(
        { CONFIG_ENCRYPTION_KEY: "too-short" },
        secrets,
        app,
      ),
    ).toThrow(/at least 32/);
  });

  it("VAPID 金鑰為 P-256 格式並持久保存", () => {
    const keys = generateVapidKeys();
    expect(Buffer.from(keys.publicKey, "base64url")).toHaveLength(65);
    expect(Buffer.from(keys.privateKey, "base64url")).toHaveLength(32);
    const first = resolveVapidKeys({}, secrets);
    expect(resolveVapidKeys({}, secrets)).toEqual(first);
    expect(() =>
      resolveVapidKeys({ VAPID_PUBLIC_KEY: "only-one" }, secrets),
    ).toThrow(/together/);
  });

  it("金鑰與資料不符時拒絕啟動，而不是讓新舊設定以不同金鑰並存", async () => {
    const root = temporaryDirectory();
    try {
      const environment = testEnvironment(root.directory);
      const first = await createRuntime(loadConfig(environment), {
        environment,
      });
      const client = await setUpAdministrator(first);
      const saved = await client.json("/api/connectors/max/settings", "PUT", {
        config: {
          accessKey: "synthetic-access",
          secretKey: "synthetic-secret",
        },
      });
      expect(saved.status).toBe(200);
      await first.stop();

      // 例如：還原了備份或搬移了資料，卻提供了另一把金鑰。
      const wrongKey = {
        ...environment,
        CONFIG_ENCRYPTION_KEY: "b".repeat(64),
      };
      await expect(
        createRuntime(loadConfig(wrongKey), { environment: wrongKey }),
      ).rejects.toBeInstanceOf(EncryptionKeyMismatchError);

      // 原本的金鑰（secrets 目錄內）仍可正常啟動。
      const again = await createRuntime(loadConfig(environment), {
        environment,
      });
      await again.stop();

      // 金鑰遺失流程：明確同意後才以新金鑰啟動。
      const accepted = {
        ...wrongKey,
        ALLSET_ACCEPT_NEW_ENCRYPTION_KEY: "true",
      };
      const replaced = await createRuntime(loadConfig(accepted), {
        environment: accepted,
      });
      await replaced.stop();
    } finally {
      root.remove();
    }
  });
});

describe("備份與還原", () => {
  it("備份可驗證、可偵測竄改，還原後資料回到備份當下的狀態", async () => {
    const started = await startTestRuntime();
    const { runtime, root } = started;
    const client = await setUpAdministrator(runtime);
    const asset = (value: number) => ({
      name: `asset-${value}`,
      category: "other",
      currency: "TWD",
      value,
      date: "2026-12-01",
    });
    await client.json("/api/manual-assets", "POST", asset(100));

    const backup = runtime.runBackup("manual");
    expect(backup.manifest.lastMigration).toMatch(/^\d{4}_/);
    expect(backup.manifest.files.map((file) => file.name)).toEqual([
      "app.sqlite",
      "platform.sqlite",
    ]);
    // 備份不包含金鑰。
    expect(listBackups(runtime.config.backupDirectory)).toHaveLength(1);
    expect(
      existsSync(path.join(backup.directory, "config-encryption-key")),
    ).toBe(false);
    expect(verifyBackup(backup.directory).createdAt).toBe(
      backup.manifest.createdAt,
    );

    // 備份之後又新增一筆。
    await client.json("/api/manual-assets", "POST", asset(200));
    expect(
      ((await (await client.request("/api/manual-assets")).json()) as unknown[])
        .length,
    ).toBe(2);

    const { config } = runtime;
    await runtime.stop();
    const restored = restoreBackup({
      backupName: backup.name,
      backupDirectory: config.backupDirectory,
      dataDirectory: config.dataDirectory,
    });
    // 原本的資料庫被保留在 replaced-*，沒有被刪除。
    expect(existsSync(path.join(restored.replaced, "app.sqlite"))).toBe(true);

    const app = new Database(config.appDatabaseFile, { readonly: true });
    try {
      expect(app.prepare("SELECT name FROM manual_assets").all()).toEqual([
        { name: "asset-100" },
      ]);
      expect(app.pragma("integrity_check", { simple: true })).toBe("ok");
    } finally {
      app.close();
    }
    // 帳號也一併還原，可以直接登入。
    const platform = new Database(config.platformDatabaseFile, {
      readonly: true,
    });
    try {
      expect(platform.prepare("SELECT username FROM auth_users").all()).toEqual(
        [{ username: "admin" }],
      );
    } finally {
      platform.close();
    }

    // 竄改備份檔 → 驗證失敗，拒絕還原。
    const target = path.join(backup.directory, "app.sqlite");
    const bytes = readFileSync(target);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    writeFileSync(target, bytes);
    expect(() => verifyBackup(backup.directory)).toThrow(
      BackupVerificationError,
    );
    expect(() =>
      restoreBackup({
        backupName: backup.name,
        backupDirectory: config.backupDirectory,
        dataDirectory: config.dataDirectory,
      }),
    ).toThrow(BackupVerificationError);

    (await import("node:fs")).rmSync(root, { recursive: true, force: true });
  });

  it("只清除過期的自動備份，保留手動備份", () => {
    const temporary = temporaryDirectory();
    try {
      const app = openSqliteDatabase(
        path.join(temporary.directory, "app.sqlite"),
      );
      const platform = openSqliteDatabase(
        path.join(temporary.directory, "platform.sqlite"),
      );
      initializePlatformDatabase(platform);
      const backups = path.join(temporary.directory, "backups");
      const old = new Date(Date.now() - 10 * 86_400_000);
      createBackup({
        appDb: app,
        platformDb: platform,
        backupDirectory: backups,
        label: "auto-daily",
        now: old,
      });
      createBackup({
        appDb: app,
        platformDb: platform,
        backupDirectory: backups,
        label: "manual",
        now: old,
      });
      createBackup({
        appDb: app,
        platformDb: platform,
        backupDirectory: backups,
        label: "auto-daily",
      });
      app.close();
      platform.close();
      expect(pruneAutomaticBackups(backups, 7)).toHaveLength(1);
      expect(
        listBackups(backups)
          .map((backup) => backup.manifest.label)
          .sort(),
      ).toEqual(["auto-daily", "manual"]);
    } finally {
      temporary.remove();
    }
  });
});

describe("日誌遮蔽", () => {
  const redactor = new Redactor();
  redactor.addSecret("0123456789abcdef-registered-secret");

  it("遮蔽已登記的機密值與常見敏感格式", () => {
    const cases: [string, string][] = [
      [
        "key=0123456789abcdef-registered-secret end",
        "0123456789abcdef-registered-secret",
      ],
      [
        "Authorization: Bearer abcDEF123456.token-value",
        "abcDEF123456.token-value",
      ],
      ['{"password":"hunter2-very-secret","user":"x"}', "hunter2-very-secret"],
      [
        "Set-Cookie: JSESSIONID=ABCDEF0123456789; Path=/",
        "JSESSIONID=ABCDEF0123456789",
      ],
      [
        "token ast_abcdefghijklmnopqrstuvwxyz012345",
        "ast_abcdefghijklmnopqrstuvwxyz012345",
      ],
      ["身分證 A123456789 登入失敗", "A123456789"],
      ["帳號 0123-4567-8901-2345 餘額不足", "0123-4567-8901-2345"],
      ["contact someone@example.com now", "someone@example.com"],
      [
        "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
        "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      ],
      ['otp="482913"', "482913"],
    ];
    for (const [input, secret] of cases) {
      const output = redactor.redact(input);
      expect(output, input).not.toContain(secret);
      expect(output, input).toContain("[REDACTED");
    }
  });

  it("保留除錯需要的內容：時間、UUID、事件名稱與金額", () => {
    const line =
      '2026-12-07T03:41:00.301Z INFO {"event":"sync_run_recovered","runId":"8fe1a607-9797-482f-9ff5-468be821c1ab","connectorId":"esun","amount":1250,"elapsedMs":48213}';
    expect(redactor.redact(line)).toBe(line);
  });
});

describe("Durable Object 與靜態檔", () => {
  let temporary: ReturnType<typeof temporaryDirectory>;
  let db: ReturnType<typeof openSqliteDatabase>;

  beforeEach(() => {
    temporary = temporaryDirectory();
    db = openSqliteDatabase(path.join(temporary.directory, "platform.sqlite"));
    initializePlatformDatabase(db);
  });
  afterEach(() => {
    db.close();
    temporary.remove();
  });

  it("上游的出口物件在本機 namespace 中維持原本的目的地限制", async () => {
    const outbound: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: Request) => {
      outbound.push(input.url);
      return new Response("ok");
    }) as typeof fetch;
    try {
      const namespace = new LocalDurableObjectNamespace(
        db,
        "MEGABANK_EGRESS",
        MegabankEgress as never,
        () => ({}),
      );
      const stub = namespace
        .asBinding()
        .getByName("megabank", { locationHint: "apac" });
      expect(
        (
          await stub.fetch("https://mobile.megabank.com.tw/api", {
            method: "POST",
            body: "{}",
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await stub.fetch("https://evil.example/api", {
            method: "POST",
            body: "{}",
          })
        ).status,
      ).toBe(403);
      expect(
        (await stub.fetch("https://mobile.megabank.com.tw/api")).status,
      ).toBe(403); // 只允許 POST
      expect(outbound).toEqual(["https://mobile.megabank.com.tw/api"]);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("物件儲存可保存二進位資料並在重啟後讀回（富邦靜態快取）", async () => {
    type Storage = Parameters<typeof createFubonStaticCache>[0];
    let storage!: Storage;
    class Probe {
      constructor(state: { storage: Storage }) {
        storage = state.storage;
      }
      fetch() {
        return new Response("ok");
      }
    }
    const namespace = new LocalDurableObjectNamespace(
      db,
      "FUBON_EGRESS",
      Probe as never,
      () => ({}),
    );
    await namespace.getByName("fubon").fetch("https://fubon/");
    const cache = createFubonStaticCache(storage);
    const url = "https://ebank.taipeifubon.com.tw/app.js";
    await cache.put(url, {
      status: 200,
      headers: [["content-type", "text/javascript"]],
      body: new Uint8Array([1, 2, 3, 250]),
    });

    // 新的 namespace 實例代表程序重啟。
    const restarted = new LocalDurableObjectNamespace(
      db,
      "FUBON_EGRESS",
      Probe as never,
      () => ({}),
    );
    await restarted.getByName("fubon").fetch("https://fubon/");
    const hit = await createFubonStaticCache(storage).get(url);
    expect(hit?.status).toBe(200);
    expect([...hit!.body]).toEqual([1, 2, 3, 250]);
    expect(await storage.list({ prefix: "static-meta:" })).toHaveProperty(
      "size",
      1,
    );
  });

  it("靜態檔不可離開網站目錄", async () => {
    const web = path.join(temporary.directory, "web");
    (await import("node:fs")).mkdirSync(path.join(web, "assets"), {
      recursive: true,
    });
    writeFileSync(path.join(web, "index.html"), "<h1>home</h1>");
    writeFileSync(path.join(web, "assets", "app-abc123.js"), "console.log(1)");
    writeFileSync(path.join(temporary.directory, "secret.txt"), "top secret");
    const assets = createAssetsBinding(web);

    const home = await assets.fetch("http://localhost/");
    expect(await home.text()).toBe("<h1>home</h1>");
    expect(home.headers.get("Cache-Control")).toBe("no-cache");
    const script = await assets.fetch("http://localhost/assets/app-abc123.js");
    expect(script.headers.get("Cache-Control")).toContain("immutable");
    expect(script.headers.get("Content-Type")).toContain("text/javascript");

    for (const attempt of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/..%2fsecret.txt",
      "/assets/../../secret.txt",
    ]) {
      const response = await assets.fetch(
        new Request(`http://localhost${attempt}`),
      );
      expect(await response.text(), attempt).not.toContain("top secret");
    }
    expect((await assets.fetch("http://localhost/missing")).status).toBe(404);
    expect(
      (await assets.fetch("http://localhost/", { method: "POST" })).status,
    ).toBe(405);
    expect(statSync(path.join(web, "index.html")).isFile()).toBe(true);
  });
});
