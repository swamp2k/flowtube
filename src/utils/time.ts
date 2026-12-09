/**
 * Parse an 'HH:MM' string into minutes since midnight [0..1439].
 */
export function parseHHMM(hhmm: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return 0;
  const h = Math.min(23, Math.max(0, Number(match[1])));
  const m = Math.min(59, Math.max(0, Number(match[2])));
  return h * 60 + m;
}

/**
 * Minutes since local midnight for a Date (respects process TZ).
 */
export function localMinutesOfDay(date: Date): number {
  return date.getHours() * 60 + date.getMinutes();
}

/**
 * Check if `minuteOfDay` falls within [startMin, endMin).
 * Supports overnight wrap-around ranges like 22:30 -> 04:00.
 */
export function isTimeInRange(minuteOfDay: number, startHHMM: string, endHHMM: string): boolean {
  const start = parseHHMM(startHHMM);
  const end = parseHHMM(endHHMM);
  if (start === end) return false;
  if (start < end) {
    return minuteOfDay >= start && minuteOfDay < end;
  }
  // Overnight wrap (e.g. 22:30 -> 04:00)
  return minuteOfDay >= start || minuteOfDay < end;
}

/**
 * Given a Date `from` and a target local 'HH:MM', return the next Date >= `from`
 * at that local wall-clock time (seconds=0, ms=0).
 */
export function nextOccurrenceOfHHMM(from: Date, hhmm: string): Date {
  const mins = parseHHMM(hhmm);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  const candidate = new Date(from.getTime());
  candidate.setHours(h, m, 0, 0);
  if (candidate.getTime() <= from.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate;
}

/**
 * Format a Date as XMLTV timestamp: YYYYMMDDHHMMSS +0000 (using UTC for unambiguous EPG).
 */
export function formatXmltvDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())} +0000`
  );
}

/**
 * Format Date to ISO string stored in SQLite (UTC, lexicographically sortable).
 */
export function toSqliteIso(date: Date): string {
  return date.toISOString();
}
