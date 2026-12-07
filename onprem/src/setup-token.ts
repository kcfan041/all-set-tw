// 首次設定權杖：在還沒有管理員帳號時，證明「建立帳號的人可以讀取這台主機的日誌或
// secrets 目錄」。避免服務被誤開到區域網路時，由第一個連進來的人搶先建立管理員。
import type Database from "better-sqlite3";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  deletePlatformMeta,
  getPlatformMeta,
  setPlatformMeta,
} from "./platform/platform-db";

type SqliteDatabase = Database.Database;

const META_KEY = "setup_token_sha256";
export const SETUP_TOKEN_FILE = "setup-token";

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export class SetupTokenManager {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly secretsDirectory: string,
  ) {}

  private get file() {
    return path.join(this.secretsDirectory, SETUP_TOKEN_FILE);
  }

  /** 產生新的權杖（舊的立即失效）並寫入 secrets 目錄；回傳明文供顯示一次。 */
  issue() {
    const token = randomBytes(18).toString("base64url");
    setPlatformMeta(this.db, META_KEY, sha256(token));
    mkdirSync(this.secretsDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(this.file, `${token}\n`, { mode: 0o600 });
    return token;
  }

  verify(token: string) {
    const expected = getPlatformMeta(this.db, META_KEY);
    if (!expected || !token) return false;
    const actual = Buffer.from(sha256(token));
    const stored = Buffer.from(expected);
    return actual.length === stored.length && timingSafeEqual(actual, stored);
  }

  clear() {
    deletePlatformMeta(this.db, META_KEY);
    if (existsSync(this.file)) rmSync(this.file, { force: true });
  }
}
