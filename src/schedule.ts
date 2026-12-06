import type { Schedule } from './model';

const MINUTE = 60_000;

const period = (s: Schedule) => s.every * (s.unit === 'hours' ? 60 : 1) * MINUTE;

function parseTime(time: string): [number, number] {
  const [hours, minutes] = time.split(':').map(Number);
  return [hours, minutes];
}

/** The most recent occurrence at or before `now` that comes after `since`, or null. */
export function latestOccurrence(s: Schedule, now: number): number | null {
  if (s.kind === 'interval') {
    const k = Math.floor((now - s.since) / period(s));
    return k >= 1 ? s.since + k * period(s) : null;
  }
  const [hh, mm] = parseTime(s.time);
  const d = new Date(now);
  for (let back = 0; back <= 7; back++) {
    const day = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back);
    if (!s.days.includes(day.getDay())) continue;
    const occurrence = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hh, mm).getTime();
    if (occurrence <= now) return occurrence > s.since ? occurrence : null;
  }
  return null;
}

/** The first occurrence after `now` that comes after `since`, or null. */
export function nextOccurrence(s: Schedule, now: number): number | null {
  if (s.kind === 'interval') {
    return s.since + Math.max(1, Math.floor((now - s.since) / period(s)) + 1) * period(s);
  }
  const [hh, mm] = parseTime(s.time);
  const d = new Date(Math.max(now, s.since));
  for (let forward = 0; forward <= 7; forward++) {
    const day = new Date(d.getFullYear(), d.getMonth(), d.getDate() + forward);
    if (!s.days.includes(day.getDay())) continue;
    const occurrence = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hh, mm).getTime();
    if (occurrence > now && occurrence > s.since) return occurrence;
  }
  return null;
}
