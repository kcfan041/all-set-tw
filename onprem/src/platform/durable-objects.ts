// Durable Object namespace 的本機實作。上游有三個物件，全部只用來固定對外連線的
// 出口位置或保存小型快取；在單一程序的地端環境中，每個名稱對應一個常駐實例即可。
//
// 支援的介面以上游實際使用者為準：namespace.getByName()／idFromName()／get()、
// stub.fetch()、ctx.storage 的 get／put／delete／list／setAlarm，以及 alarm()。
import type Database from "better-sqlite3";
import { deserialize, serialize } from "node:v8";

type SqliteDatabase = Database.Database;

type DurableObjectInstance = {
  fetch?: (request: Request) => Response | Promise<Response>;
  alarm?: () => void | Promise<void>;
};

type DurableObjectClass<TEnv> = new (
  ctx: DurableObjectState,
  env: TEnv,
) => DurableObjectInstance;

class LocalDurableObjectStorage {
  private alarmAt: number | null = null;
  private alarmTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly namespace: string,
    private readonly object: string,
    private readonly onAlarm: () => Promise<void>,
  ) {}

  async get(keyOrKeys: string | string[]): Promise<unknown> {
    if (Array.isArray(keyOrKeys)) {
      const result = new Map<string, unknown>();
      for (const key of keyOrKeys) {
        const value = this.read(key);
        if (value !== undefined) result.set(key, value);
      }
      return result;
    }
    return this.read(keyOrKeys);
  }

  private read(key: string): unknown {
    const row = this.db
      .prepare(
        "SELECT value FROM durable_object_storage WHERE namespace = ? AND object = ? AND key = ?",
      )
      .get(this.namespace, this.object, key) as { value: Buffer } | undefined;
    return row ? deserialize(row.value) : undefined;
  }

  async put(
    keyOrEntries: string | Record<string, unknown>,
    value?: unknown,
  ): Promise<void> {
    const entries =
      typeof keyOrEntries === "string"
        ? [[keyOrEntries, value] as const]
        : Object.entries(keyOrEntries);
    const write = this.db.transaction(() => {
      const statement = this.db.prepare(
        `INSERT INTO durable_object_storage (namespace, object, key, value)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (namespace, object, key) DO UPDATE SET value = excluded.value`,
      );
      for (const [key, entry] of entries)
        statement.run(this.namespace, this.object, key, serialize(entry));
    });
    write();
  }

  async delete(keyOrKeys: string | string[]): Promise<boolean | number> {
    const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
    const remove = this.db.transaction(() => {
      const statement = this.db.prepare(
        "DELETE FROM durable_object_storage WHERE namespace = ? AND object = ? AND key = ?",
      );
      let deleted = 0;
      for (const key of keys)
        deleted += statement.run(this.namespace, this.object, key).changes;
      return deleted;
    });
    const deleted = remove();
    return Array.isArray(keyOrKeys) ? deleted : deleted > 0;
  }

  async deleteAll(): Promise<void> {
    this.db
      .prepare(
        "DELETE FROM durable_object_storage WHERE namespace = ? AND object = ?",
      )
      .run(this.namespace, this.object);
  }

  async list(
    options: {
      prefix?: string;
      start?: string;
      end?: string;
      limit?: number;
      reverse?: boolean;
    } = {},
  ): Promise<Map<string, unknown>> {
    const rows = this.db
      .prepare(
        `SELECT key, value FROM durable_object_storage
         WHERE namespace = ? AND object = ? ORDER BY key`,
      )
      .all(this.namespace, this.object) as { key: string; value: Buffer }[];
    let filtered = rows.filter(
      ({ key }) =>
        (options.prefix === undefined || key.startsWith(options.prefix)) &&
        (options.start === undefined || key >= options.start) &&
        (options.end === undefined || key < options.end),
    );
    if (options.reverse) filtered = filtered.reverse();
    if (options.limit !== undefined)
      filtered = filtered.slice(0, options.limit);
    return new Map(filtered.map(({ key, value }) => [key, deserialize(value)]));
  }

  // 上游只用 alarm 關閉閒置的瀏覽器；重啟時瀏覽器已隨程序結束，alarm 不需持久化。
  async setAlarm(scheduledTime: number | Date): Promise<void> {
    const at =
      scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
    this.clearAlarmTimer();
    this.alarmAt = at;
    this.alarmTimer = setTimeout(
      () => {
        this.alarmAt = null;
        this.alarmTimer = undefined;
        void this.onAlarm().catch(() => undefined);
      },
      Math.max(0, at - Date.now()),
    );
    this.alarmTimer.unref?.();
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }

  async deleteAlarm(): Promise<void> {
    this.clearAlarmTimer();
    this.alarmAt = null;
  }

  private clearAlarmTimer() {
    if (this.alarmTimer) clearTimeout(this.alarmTimer);
    this.alarmTimer = undefined;
  }

  dispose() {
    this.clearAlarmTimer();
  }
}

export class LocalDurableObjectNamespace<TEnv> {
  private readonly instances = new Map<
    string,
    { instance: DurableObjectInstance; storage: LocalDurableObjectStorage }
  >();

  constructor(
    private readonly db: SqliteDatabase,
    private readonly namespace: string,
    private readonly objectClass: DurableObjectClass<TEnv>,
    private readonly env: () => TEnv,
  ) {}

  private resolve(name: string) {
    const existing = this.instances.get(name);
    if (existing) return existing.instance;
    const storage = new LocalDurableObjectStorage(
      this.db,
      this.namespace,
      name,
      async () => {
        await this.instances.get(name)?.instance.alarm?.();
      },
    );
    const state = {
      id: { name, toString: () => `${this.namespace}:${name}` },
      storage,
      waitUntil: (promise: Promise<unknown>) => {
        void Promise.resolve(promise).catch(() => undefined);
      },
      blockConcurrencyWhile: <T>(callback: () => Promise<T>) => callback(),
    } as unknown as DurableObjectState;
    const instance = new this.objectClass(state, this.env());
    this.instances.set(name, { instance, storage });
    return instance;
  }

  private stub(name: string) {
    return {
      id: { name, toString: () => `${this.namespace}:${name}` },
      name,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const instance = this.resolve(name);
        if (!instance.fetch)
          throw new Error(`Durable Object ${this.namespace} has no fetch().`);
        return instance.fetch(
          new Request(input as Request, init as RequestInit),
        );
      },
    };
  }

  /** locationHint 等選項在單機環境沒有意義：出口永遠是這台主機。 */
  getByName(name: string, _options?: unknown) {
    return this.stub(name);
  }

  idFromName(name: string) {
    return { name, toString: () => `${this.namespace}:${name}` };
  }

  get(id: { name?: string }, _options?: unknown) {
    if (!id.name)
      throw new Error("Local Durable Objects only support named ids.");
    return this.stub(id.name);
  }

  asBinding(): DurableObjectNamespace {
    return this as unknown as DurableObjectNamespace;
  }

  dispose() {
    for (const { storage } of this.instances.values()) storage.dispose();
    this.instances.clear();
  }
}
