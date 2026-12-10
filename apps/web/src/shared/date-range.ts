export interface MonthRange {
  from: string;
  to: string;
}

export function recentMonthRange(count: number, now = new Date()): MonthRange {
  return monthRangeEndingAt(monthKey(now), count);
}

export function monthRangeEndingAt(month: string, count: number): MonthRange {
  const [year, monthNumber] = month.split("-").map(Number);
  const start = new Date(year, monthNumber - count, 1);
  return {
    from: monthKey(start),
    to: month,
  };
}

export function recentMonthKeys(count: number, now = new Date()) {
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(
      now.getFullYear(),
      now.getMonth() - count + 1 + index,
      1,
    );
    return monthKey(date);
  });
}

function monthKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

/** 以 `month` 結尾的連續 `count` 個月份鍵，由舊到新。 */
export function monthKeysEndingAt(month: string, count: number) {
  const [year, monthNumber] = month.split("-").map(Number);
  return Array.from({ length: count }, (_, index) =>
    monthKey(new Date(year, monthNumber - count + index, 1)),
  );
}

/**
 * `from` 到 `to`（含）的月份鍵，由舊到新。超過 `limit` 個月時只保留最近的 `limit` 個，
 * 避免一筆日期異常的資料讓月份選單過長。
 */
export function monthKeysBetween(from: string, to: string, limit = 240) {
  const keys: string[] = [];
  const [year, monthNumber] = to.split("-").map(Number);
  for (let back = 0; back < limit; back += 1) {
    const key = monthKey(new Date(year, monthNumber - 1 - back, 1));
    if (key < from) break;
    keys.push(key);
  }
  return keys.reverse();
}

/** 月份鍵往前（負數）或往後（正數）移動 `delta` 個月。 */
export function shiftMonthKey(month: string, delta: number) {
  const [year, monthNumber] = month.split("-").map(Number);
  return monthKey(new Date(year, monthNumber - 1 + delta, 1));
}
