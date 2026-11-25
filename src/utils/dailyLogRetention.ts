export function getTimestampMillis(ts: unknown): number | null {
  if (!ts) return null;
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    return Number.isNaN(parsed) ? null : parsed;
  }
  if (
    typeof ts === 'object' &&
    'toMillis' in ts &&
    typeof (ts as { toMillis: () => number }).toMillis === 'function'
  ) {
    return (ts as { toMillis: () => number }).toMillis();
  }
  if (
    typeof ts === 'object' &&
    'seconds' in ts &&
    typeof (ts as { seconds: number }).seconds === 'number'
  ) {
    return (ts as { seconds: number }).seconds * 1000;
  }
  return null;
}

export function getStartOfLocalDayMs(now = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
}

export function getLocalDateKey(now = new Date()): string {
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Returns true if the document belongs to the current local calendar day.
 * Pending Firestore serverTimestamp() values (null during optimistic local write)
 * are treated as current day so freshly logged items appear immediately.
 */
export function isFromCurrentDay(createdAt: unknown, now = new Date()): boolean {
  const ms = getTimestampMillis(createdAt);
  if (ms === null) return true;
  return ms >= getStartOfLocalDayMs(now);
}

/**
 * Returns true strictly when createdAt resolves to a valid timestamp before today's local midnight.
 */
export function isFromPreviousDay(createdAt: unknown, now = new Date()): boolean {
  const ms = getTimestampMillis(createdAt);
  if (ms === null) return false;
  return ms < getStartOfLocalDayMs(now);
}

export function filterCurrentDayLogs<T extends { createdAt?: unknown }>(
  items: T[],
  now = new Date()
): T[] {
  const startMs = getStartOfLocalDayMs(now);
  return items.filter((item) => {
    const ms = getTimestampMillis(item.createdAt);
    return ms === null || ms >= startMs;
  });
}

/**
 * Returns milliseconds until 00:00:02 of the next local calendar day so an open counter tab
 * automatically clears and purges previous-day logs right after midnight.
 */
export function getMsUntilNextLocalMidnight(now = new Date()): number {
  const nextMidnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    2,
    0
  ).getTime();
  return Math.max(1000, nextMidnight - now.getTime());
}
