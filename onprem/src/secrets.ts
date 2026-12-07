// 加密金鑰與 VAPID 金鑰的管理。
//
// 原則：
// - 金鑰與資料庫放在不同的目錄／Docker volume（secrets vs. data），備份資料庫不會連同金鑰外流。
// - 沒有任何內建的預設金鑰。使用者未提供時，第一次啟動才以 CSPRNG 產生並寫入 secrets 目錄。
// - 資料庫已有加密資料但找不到金鑰時拒絕啟動，絕不產生新金鑰覆蓋（那會讓既有憑證永久無法解密）。
//   這與上游 scripts/deploy-with-vapid.mjs 的保護邏輯相同。
import type Database from "better-sqlite3";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { ConfigError, readSecretVariable, type Environment } from "./config";

type SqliteDatabase = Database.Database;

export const ENCRYPTION_KEY_FILE = "config-encryption-key";
const VAPID_FILE = "vapid.json";
const MINIMUM_KEY_LENGTH = 32;

export class EncryptionKeyMissingError extends Error {
  constructor(secretsDirectory: string) {
    super(
      [
        "資料庫內已有加密的連線設定，但找不到加密金鑰，拒絕啟動。",
        `請把原本的金鑰還原到 ${path.join(secretsDirectory, ENCRYPTION_KEY_FILE)}，`,
        "或以 CONFIG_ENCRYPTION_KEY／CONFIG_ENCRYPTION_KEY_FILE 提供。",
        "系統不會自動產生新金鑰：新金鑰無法解開既有的銀行憑證。",
        "若金鑰已確定遺失，請參考 onprem/docs/SECURITY.md 的「金鑰遺失」章節。",
      ].join("\n"),
    );
    this.name = "EncryptionKeyMissingError";
  }
}

function writeSecretFile(file: string, content: string) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, content, { mode: 0o600, flag: "wx" });
  // umask 可能放寬權限；Windows 上 chmod 僅影響唯讀旗標。
  chmodSync(file, 0o600);
}

/** 資料庫是否已經有以金鑰加密過的資料。 */
export function hasEncryptedData(db: SqliteDatabase) {
  const table = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connector_settings'",
    )
    .get();
  if (!table) return false;
  return (
    db.prepare("SELECT 1 FROM connector_settings LIMIT 1").get() !== undefined
  );
}

export type EncryptionKeySource = "environment" | "file" | "generated";

export function resolveEncryptionKey(
  env: Environment,
  secretsDirectory: string,
  db: SqliteDatabase,
): { key: string; source: EncryptionKeySource } {
  const supplied = readSecretVariable(env, "CONFIG_ENCRYPTION_KEY");
  if (supplied && supplied !== "auto") {
    if (supplied.length < MINIMUM_KEY_LENGTH)
      throw new ConfigError(
        `CONFIG_ENCRYPTION_KEY must be at least ${MINIMUM_KEY_LENGTH} characters.`,
      );
    return { key: supplied, source: "environment" };
  }

  // 從 Cloudflare 搬遷、且原本使用 auto 模式的部署，可直接沿用原金鑰。
  const migrated = readSecretVariable(env, "GENERATED_CONFIG_ENCRYPTION_KEY");
  if (migrated && migrated !== "auto")
    return { key: migrated, source: "environment" };

  const file = path.join(secretsDirectory, ENCRYPTION_KEY_FILE);
  if (existsSync(file)) {
    const key = readFileSync(file, "utf8").trim();
    if (key.length < MINIMUM_KEY_LENGTH)
      throw new ConfigError(`Encryption key file is invalid: ${file}`);
    return { key, source: "file" };
  }

  // 金鑰確定遺失時，使用者可以明確選擇放棄既有的連線設定並改用新金鑰；
  // 之後需在網頁上將各資料來源解除連結並重新輸入帳密。這絕不是預設行為。
  const acceptNewKey = ["1", "true", "yes", "on"].includes(
    (env.ALLSET_ACCEPT_NEW_ENCRYPTION_KEY ?? "").trim().toLowerCase(),
  );
  if (hasEncryptedData(db) && !acceptNewKey)
    throw new EncryptionKeyMissingError(secretsDirectory);

  const key = randomBytes(32).toString("hex");
  writeSecretFile(file, `${key}\n`);
  return { key, source: "generated" };
}

function base64Url(bytes: Buffer) {
  return bytes.toString("base64url");
}

/** 產生 Web Push 用的 VAPID 金鑰（P-256），格式與 web-push 套件相同。 */
export function generateVapidKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const jwk = privateKey.export({ format: "jwk" });
  const publicJwk = publicKey.export({ format: "jwk" });
  const uncompressed = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(publicJwk.x!, "base64url"),
    Buffer.from(publicJwk.y!, "base64url"),
  ]);
  return {
    publicKey: base64Url(uncompressed),
    privateKey: base64Url(Buffer.from(jwk.d!, "base64url")),
  };
}

export function resolveVapidKeys(env: Environment, secretsDirectory: string) {
  const publicKey = readSecretVariable(env, "VAPID_PUBLIC_KEY");
  const privateKey = readSecretVariable(env, "VAPID_PRIVATE_KEY");
  if (publicKey || privateKey) {
    if (!publicKey || !privateKey)
      throw new ConfigError(
        "VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be provided together.",
      );
    return { publicKey, privateKey };
  }
  const file = path.join(secretsDirectory, VAPID_FILE);
  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      publicKey?: string;
      privateKey?: string;
    };
    if (!parsed.publicKey || !parsed.privateKey)
      throw new ConfigError(`VAPID key file is invalid: ${file}`);
    return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
  }
  const keys = generateVapidKeys();
  writeSecretFile(file, `${JSON.stringify(keys)}\n`);
  return keys;
}
