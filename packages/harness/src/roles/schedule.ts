const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** now より後で、UTC の hour 時になる最初の時刻。 */
export function nextHour(now: number, hour: number): number {
  const day = Math.floor(now / DAY) * DAY;
  const today = day + hour * HOUR;
  return today > now ? today : today + DAY;
}

/** now より後で、UTC の weekday 曜日の hour 時になる最初の時刻。0 が日曜。 */
export function nextWeekday(now: number, weekday: number, hour: number): number {
  let at = nextHour(now, hour);
  while (new Date(at).getUTCDay() !== weekday) at += DAY;
  return at;
}
