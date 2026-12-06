process.env.TZ = 'America/New_York';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Schedule } from '../../model';
import { latestOccurrence, nextOccurrence } from '../../schedule';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const local = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();

const interval = (every: number, unit: Schedule['unit'], since: number): Schedule => ({
  enabled: true,
  kind: 'interval',
  every,
  unit,
  time: '09:00',
  days: [0, 1, 2, 3, 4, 5, 6],
  since,
});

const daily = (time: string, days: number[], since: number): Schedule => ({
  enabled: true,
  kind: 'daily',
  every: 1,
  unit: 'hours',
  time,
  days,
  since,
});

test('runs in the New York time zone', () => {
  assert.equal(new Date(2026, 0, 1).getTimezoneOffset(), 300);
  assert.equal(new Date(2026, 6, 1).getTimezoneOffset(), 240);
});

test('interval: occurrences are counted from since', () => {
  const since = local(2026, 12, 5, 10, 7);
  const s = interval(15, 'minutes', since);
  assert.equal(latestOccurrence(s, since), null);
  assert.equal(latestOccurrence(s, since + 14 * MINUTE), null);
  assert.equal(latestOccurrence(s, since + 15 * MINUTE), since + 15 * MINUTE);
  assert.equal(latestOccurrence(s, since + 31 * MINUTE), since + 30 * MINUTE);
  assert.equal(nextOccurrence(s, since), since + 15 * MINUTE);
  assert.equal(nextOccurrence(s, since + 31 * MINUTE), since + 45 * MINUTE);
});

test('interval: hours', () => {
  const since = local(2026, 12, 5, 10);
  const s = interval(2, 'hours', since);
  assert.equal(latestOccurrence(s, since + 3 * HOUR), since + 2 * HOUR);
  assert.equal(nextOccurrence(s, since + 3 * HOUR), since + 4 * HOUR);
});

test('interval: hourly runs keep real-time spacing across the spring change', () => {
  const since = local(2026, 3, 8, 0);
  const s = interval(1, 'hours', since);
  const third = since + 3 * HOUR;
  assert.equal(latestOccurrence(s, third + 1000), third);
  assert.equal(new Date(third).getHours(), 4);
});

test('daily: every day', () => {
  const since = local(2026, 12, 1);
  const s = daily('09:00', [0, 1, 2, 3, 4, 5, 6], since);
  assert.equal(latestOccurrence(s, local(2026, 12, 5, 8, 59)), local(2026, 12, 4, 9));
  assert.equal(latestOccurrence(s, local(2026, 12, 5, 9)), local(2026, 12, 5, 9));
  assert.equal(nextOccurrence(s, local(2026, 12, 5, 9)), local(2026, 12, 6, 9));
});

test('daily: weekdays only', () => {
  const since = local(2026, 11, 30);
  const s = daily('09:00', [1, 2, 3, 4, 5], since);
  // 2026-12-05 is a Saturday.
  assert.equal(latestOccurrence(s, local(2026, 12, 5, 12)), local(2026, 12, 4, 9));
  assert.equal(nextOccurrence(s, local(2026, 12, 5, 12)), local(2026, 12, 7, 9));
  assert.equal(latestOccurrence(s, local(2026, 12, 4, 8, 59)), local(2026, 12, 3, 9));
});

test('daily: nothing at or before since runs', () => {
  const s = daily('09:00', [0, 1, 2, 3, 4, 5, 6], local(2026, 12, 4, 10));
  assert.equal(latestOccurrence(s, local(2026, 12, 5, 8)), null);
  assert.equal(latestOccurrence(s, local(2026, 12, 5, 9)), local(2026, 12, 5, 9));
  const exact = daily('09:00', [0, 1, 2, 3, 4, 5, 6], local(2026, 12, 5, 9));
  assert.equal(latestOccurrence(exact, local(2026, 12, 5, 9, 30)), null);
  assert.equal(nextOccurrence(exact, local(2026, 12, 5, 9, 30)), local(2026, 12, 6, 9));
});

test('daily: a time skipped by the spring change runs just after the gap', () => {
  const s = daily('02:30', [0, 1, 2, 3, 4, 5, 6], local(2026, 3, 7));
  const occurrence = latestOccurrence(s, local(2026, 3, 8, 4));
  assert.equal(occurrence, local(2026, 3, 8, 3, 30));
  assert.equal(new Date(occurrence!).getHours(), 3);
  assert.equal(latestOccurrence(s, local(2026, 3, 8, 3, 29)), local(2026, 3, 7, 2, 30));
});

test('daily: a time repeated by the fall change has one occurrence', () => {
  const s = daily('01:30', [0, 1, 2, 3, 4, 5, 6], local(2026, 10, 31));
  const first = Date.UTC(2026, 10, 1, 5, 30);
  const second = Date.UTC(2026, 10, 1, 6, 30);
  assert.equal(latestOccurrence(s, first + MINUTE), first);
  assert.equal(latestOccurrence(s, second + MINUTE), first);
});

test('clock set back before since: nothing is due', () => {
  const since = local(2026, 12, 5, 10);
  assert.equal(latestOccurrence(interval(5, 'minutes', since), since - HOUR), null);
  assert.equal(nextOccurrence(interval(5, 'minutes', since), since - HOUR), since + 5 * MINUTE);
  assert.equal(latestOccurrence(daily('09:00', [0, 1, 2, 3, 4, 5, 6], since), since - 2 * HOUR), null);
});
