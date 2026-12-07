// 備份與還原。備份以 SQLite 的 VACUUM INTO 產生：服務執行中也能取得交易一致的快照。
//
// 備份內容：app.sqlite（金融資料與加密後的連線設定）與 platform.sqlite（帳號、token、Queue）。
// 備份「不包含」加密金鑰：金鑰在另一個 volume，必須另外保管。只有備份檔而沒有金鑰的人
// 無法解開銀行憑證；反過來說，遺失金鑰的話備份裡的憑證也救不回來。
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

type SqliteDatabase = Database.Database;

export const AUTO_BACKUP_PREFIX = "auto-";
const DATABASE_FILES = ["app.sqlite", "platform.sqlite"] as const;
const MANIFEST = "manifest.json";

export type BackupManifest = {
  createdAt: string;
  label: string;
  lastMigration: string | null;
  build?: Record<string, unknown>;
  files: { name: string; bytes: number; sha256: string }[];
  note: string;
};

function sha256File(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function timestamp(date: Date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "Z");
}

function lastMigration(db: SqliteDatabase) {
  try {
    const row = db
      .prepare("SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1")
      .get() as { name: string } | undefined;
    return row?.name ?? null;
  } catch {
    return null;
  }
}

export function createBackup(input: {
  appDb: SqliteDatabase;
  platformDb: SqliteDatabase;
  backupDirectory: string;
  label?: string;
  build?: Record<string, unknown>;
  now?: Date;
}) {
  const label = (input.label ?? "manual").replace(/[^A-Za-z0-9._-]/g, "-");
  const name = `${label.startsWith(AUTO_BACKUP_PREFIX) ? "" : ""}${label}-${timestamp(input.now ?? new Date())}`;
  const directory = path.join(input.backupDirectory, name);
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  const sources: Record<(typeof DATABASE_FILES)[number], SqliteDatabase> = {
    "app.sqlite": input.appDb,
    "platform.sqlite": input.platformDb,
  };
  const files = DATABASE_FILES.map((file) => {
    const target = path.join(directory, file);
    sources[file].prepare("VACUUM INTO ?").run(target);
    return {
      name: file,
      bytes: statSync(target).size,
      sha256: sha256File(target),
    };
  });
  const manifest: BackupManifest = {
    createdAt: (input.now ?? new Date()).toISOString(),
    label,
    lastMigration: lastMigration(input.appDb),
    build: input.build,
    files,
    note: "The encryption key is NOT part of this backup. Keep it separately; without it the stored bank credentials cannot be decrypted.",
  };
  writeFileSync(
    path.join(directory, MANIFEST),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { mode: 0o600 },
  );
  return { name, directory, manifest };
}

export function listBackups(backupDirectory: string) {
  if (!existsSync(backupDirectory)) return [];
  return readdirSync(backupDirectory, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        existsSync(path.join(backupDirectory, entry.name, MANIFEST)),
    )
    .map((entry) => {
      const manifest = JSON.parse(
        readFileSync(path.join(backupDirectory, entry.name, MANIFEST), "utf8"),
      ) as BackupManifest;
      return { name: entry.name, manifest };
    })
    .sort((a, b) => a.manifest.createdAt.localeCompare(b.manifest.createdAt));
}

/** 只刪除自動備份；手動備份與 migration 前的快照由使用者自行管理。 */
export function pruneAutomaticBackups(
  backupDirectory: string,
  retentionDays: number,
  now = Date.now(),
) {
  const removed: string[] = [];
  for (const { name, manifest } of listBackups(backupDirectory)) {
    if (!name.startsWith(AUTO_BACKUP_PREFIX)) continue;
    if (now - Date.parse(manifest.createdAt) < retentionDays * 86_400_000)
      continue;
    rmSync(path.join(backupDirectory, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

export class BackupVerificationError extends Error {}

/** 檢查雜湊與 SQLite 完整性；通過才允許還原。 */
export function verifyBackup(directory: string): BackupManifest {
  const manifestFile = path.join(directory, MANIFEST);
  if (!existsSync(manifestFile))
    throw new BackupVerificationError(`找不到備份資訊檔：${manifestFile}`);
  const manifest = JSON.parse(
    readFileSync(manifestFile, "utf8"),
  ) as BackupManifest;
  for (const expected of manifest.files) {
    const file = path.join(directory, expected.name);
    if (!existsSync(file))
      throw new BackupVerificationError(`備份缺少檔案：${expected.name}`);
    if (sha256File(file) !== expected.sha256)
      throw new BackupVerificationError(
        `備份檔案雜湊不符，可能已損毀或被修改：${expected.name}`,
      );
    const db = new Database(file, { readonly: true });
    try {
      const result = db.pragma("integrity_check", { simple: true });
      if (result !== "ok")
        throw new BackupVerificationError(
          `SQLite 完整性檢查失敗：${expected.name}`,
        );
    } finally {
      db.close();
    }
  }
  if (!manifest.files.some((file) => file.name === "app.sqlite"))
    throw new BackupVerificationError("備份不包含 app.sqlite。");
  return manifest;
}

/**
 * 還原備份。呼叫前必須先停止服務。現有的資料庫不會被刪除，而是移到
 * backups/replaced-<時間>/，還原結果不如預期時可以再搬回來。
 */
export function restoreBackup(input: {
  backupName: string;
  backupDirectory: string;
  dataDirectory: string;
  now?: Date;
}) {
  const source = path.join(input.backupDirectory, input.backupName);
  const manifest = verifyBackup(source);

  const replaced = path.join(
    input.backupDirectory,
    `replaced-${timestamp(input.now ?? new Date())}`,
  );
  mkdirSync(replaced, { recursive: true, mode: 0o700 });
  for (const file of DATABASE_FILES) {
    for (const suffix of ["", "-wal", "-shm"]) {
      const current = path.join(input.dataDirectory, `${file}${suffix}`);
      if (existsSync(current))
        renameSync(current, path.join(replaced, `${file}${suffix}`));
    }
  }
  for (const file of manifest.files) {
    const target = path.join(input.dataDirectory, file.name);
    copyFileSync(path.join(source, file.name), target);
    chmodSync(target, 0o600);
  }
  return { manifest, replaced };
}
