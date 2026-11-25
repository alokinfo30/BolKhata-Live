import { describe, expect, it } from 'vitest';
import {
  filterCurrentDayLogs,
  getLocalDateKey,
  getMsUntilNextLocalMidnight,
  getStartOfLocalDayMs,
  getTimestampMillis,
  isFromCurrentDay,
  isFromPreviousDay,
} from '../src/utils/dailyLogRetention';

describe('dailyLogRetention', () => {
  const fixedNow = new Date(2026, 4, 15, 14, 30, 0, 0); // May 15, 2026 14:30 local
  const startOfTodayMs = getStartOfLocalDayMs(fixedNow);

  it('parses numeric, Date, ISO string, Firestore Timestamp-like, and {seconds} objects', () => {
    expect(getTimestampMillis(startOfTodayMs + 5000)).toBe(startOfTodayMs + 5000);
    expect(getTimestampMillis(fixedNow)).toBe(fixedNow.getTime());
    expect(getTimestampMillis(fixedNow.toISOString())).toBe(fixedNow.getTime());
    expect(getTimestampMillis({ toMillis: () => startOfTodayMs + 1000 })).toBe(
      startOfTodayMs + 1000
    );
    expect(getTimestampMillis({ seconds: Math.floor(startOfTodayMs / 1000) })).toBe(
      Math.floor(startOfTodayMs / 1000) * 1000
    );
    expect(getTimestampMillis(null)).toBeNull();
    expect(getTimestampMillis(undefined)).toBeNull();
  });

  it('formats local date key as YYYY-MM-DD', () => {
    expect(getLocalDateKey(fixedNow)).toBe('2026-05-15');
  });

  it('distinguishes current-day logs from previous-day logs accurately', () => {
    const todayMorning = new Date(2026, 4, 15, 0, 0, 1, 0);
    const yesterdayLateNight = new Date(2026, 4, 14, 23, 59, 59, 999);
    const threeDaysAgo = new Date(2026, 4, 12, 10, 0, 0, 0);

    expect(isFromCurrentDay(todayMorning, fixedNow)).toBe(true);
    expect(isFromPreviousDay(todayMorning, fixedNow)).toBe(false);

    expect(isFromCurrentDay(yesterdayLateNight, fixedNow)).toBe(false);
    expect(isFromPreviousDay(yesterdayLateNight, fixedNow)).toBe(true);

    expect(isFromCurrentDay(threeDaysAgo, fixedNow)).toBe(false);
    expect(isFromPreviousDay(threeDaysAgo, fixedNow)).toBe(true);
  });

  it('treats pending optimistic serverTimestamp() nulls as current day and never previous day', () => {
    expect(isFromCurrentDay(null, fixedNow)).toBe(true);
    expect(isFromPreviousDay(null, fixedNow)).toBe(false);
    expect(isFromCurrentDay(undefined, fixedNow)).toBe(true);
    expect(isFromPreviousDay(undefined, fixedNow)).toBe(false);
  });

  it('filters log lists so only current-day and pending optimistic logs remain', () => {
    const logs = [
      { id: 'old-1', createdAt: new Date(2026, 4, 13, 18, 0, 0) },
      { id: 'yesterday', createdAt: { toMillis: () => startOfTodayMs - 1 } },
      { id: 'today-1', createdAt: { toMillis: () => startOfTodayMs } },
      { id: 'today-2', createdAt: fixedNow },
      { id: 'optimistic', createdAt: null },
    ];

    const kept = filterCurrentDayLogs(logs, fixedNow);
    expect(kept.map((x) => x.id)).toEqual(['today-1', 'today-2', 'optimistic']);
  });

  it('computes milliseconds until 00:00:02 of next local calendar day', () => {
    const delay = getMsUntilNextLocalMidnight(fixedNow);
    const expectedTarget = new Date(2026, 4, 16, 0, 0, 2, 0).getTime();
    expect(delay).toBe(expectedTarget - fixedNow.getTime());
    expect(delay).toBeGreaterThan(0);
  });
});
