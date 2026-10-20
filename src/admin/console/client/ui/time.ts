/** relativeTime(ms): Chinese relative time for list/page timestamps.
 *  <1 min 「刚刚」, <1 h 「N 分钟前」, same day 「N 小时前」, yesterday 「昨天」,
 *  older 「M/D」. `now` is injectable for tests; future stamps read 「刚刚」. */
export function relativeTime(ms: number, now: number = Date.now()): string {
  const diff = now - ms;
  if (!Number.isFinite(diff) || diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  const then = new Date(ms), today = new Date(now);
  const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((dayStart(today) - dayStart(then)) / 86_400_000);
  if (days <= 0) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (days === 1) return "昨天";
  return `${then.getMonth() + 1}/${then.getDate()}`;
}
