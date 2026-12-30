import type { OpenPeriod } from '../types';

export function packOpenPeriods(periods: OpenPeriod[]): string {
  return periods.map(p => `${p.day}${p.open}${p.close}`).join(',');
}

function periodMatchesNow(openDay: number, open: string, close: string, day: number, time: string): boolean {
  const closeDay = close < open ? (openDay + 1) % 7 : openDay;

  if (openDay === day && closeDay === day) {
    return time >= open && time < close;
  }
  // overnight period: check if we're before the close (next day)
  if (closeDay === day && time < close) return true;
  // overnight period: check if we're after the open (today)
  if (openDay === day && time >= open) return true;
  return false;
}

export function isOpenNow(periods: OpenPeriod[] | string, now = new Date()): boolean {
  const day = now.getDay();
  const time = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;

  if (typeof periods === 'string') {
    for (let i = 0; i + 9 <= periods.length; i += 10) {
      const openDay = periods.charCodeAt(i) - 48;
      const open = periods.slice(i + 1, i + 5);
      const close = periods.slice(i + 5, i + 9);
      if (periodMatchesNow(openDay, open, close, day, time)) return true;
    }
    return false;
  }

  return periods.some(({ day: openDay, open, close }) =>
    periodMatchesNow(openDay, open, close, day, time)
  );
}
