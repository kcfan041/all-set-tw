// 上游是為 Cloudflare Workers 寫的，那裡的行程時區固定是 UTC，部分日期處理
// （例如集保的民國日期、電子發票）使用了依賴行程時區的 Date 方法。
// 行程若跑在 Asia/Taipei，這些日期會往前偏一天，從 Cloudflare 搬來的資料在下次同步時會出現重複。
//
// 因此 Node.js 行程一律跑在 UTC。使用者的時區（ALLSET_TIMEZONE）只用在明確指定 timeZone 的計算，
// 例如每日備份的時間。
export const PROCESS_TIMEZONE = "UTC";

export function enforceUtcProcessTimezone() {
  if (process.env.TZ !== PROCESS_TIMEZONE) process.env.TZ = PROCESS_TIMEZONE;
}

export function isValidTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
