/**
 * Time-based automation schedule evaluator supporting both `HH:mm` daily
 * times and 5-field cron expressions (`min hour dom month dow`) in a given
 * IANA timezone.
 */

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  dow: number; // 0 (Sun) - 6 (Sat)
  hour: number;
  minute: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getLocalParts(date: Date, timeZone: string): LocalDateParts {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(date);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    return {
      year: Number(get('year')),
      month: Number(get('month')),
      day: Number(get('day')),
      dow: WEEKDAY_MAP[get('weekday')] ?? date.getUTCDay(),
      hour: Number(get('hour')) % 24,
      minute: Number(get('minute')),
    };
  } catch {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      dow: date.getUTCDay(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
    };
  }
}

function matchCronField(expr: string, value: number, min: number, max: number): boolean {
  for (const part of expr.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [rangeStr, stepStr] = trimmed.split('/');
    const step = stepStr ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step <= 0) continue;

    if (rangeStr === '*') {
      if ((value - min) % step === 0) return true;
      continue;
    }
    if (rangeStr.includes('-')) {
      const [aStr, bStr] = rangeStr.split('-');
      const a = Number(aStr);
      const b = Number(bStr);
      if (Number.isInteger(a) && Number.isInteger(b) && value >= a && value <= b) {
        if ((value - a) % step === 0) return true;
      }
      continue;
    }
    const exact = Number(rangeStr);
    if (Number.isInteger(exact) && exact >= min && exact <= max && value === exact) {
      return true;
    }
  }
  return false;
}

export function isTimeBasedAutomationDue(
  schedule: string | null | undefined,
  lastExecutedAt: string | null | undefined,
  now: Date = new Date(),
  timeZone: string = 'UTC',
): boolean {
  const clean = schedule?.trim();
  if (!clean) return false;

  const current = getLocalParts(now, timeZone);
  const lastDate = lastExecutedAt ? new Date(lastExecutedAt) : null;
  const lastValid = lastDate && Number.isFinite(lastDate.getTime()) ? lastDate : null;
  const last = lastValid ? getLocalParts(lastValid, timeZone) : null;

  // Format 1: Daily "HH:mm"
  const hhmm = clean.match(/^(\d{1,2}):(\d{2})$/);
  if (hhmm) {
    const targetHour = Number(hhmm[1]);
    const targetMin = Number(hhmm[2]);
    if (targetHour < 0 || targetHour > 23 || targetMin < 0 || targetMin > 59) return false;

    const alreadyRanToday =
      last !== null &&
      last.year === current.year &&
      last.month === current.month &&
      last.day === current.day;
    if (alreadyRanToday) return false;

    const nowMins = current.hour * 60 + current.minute;
    const targetMins = targetHour * 60 + targetMin;
    // Allow firing within a 60-minute window after target time so low-frequency crons catch it.
    return nowMins >= targetMins && nowMins < targetMins + 60;
  }

  // Format 2: Standard 5-field cron expression
  const fields = clean.split(/\s+/);
  if (fields.length === 5) {
    const [minExpr, hourExpr, domExpr, monthExpr, dowExpr] = fields;
    if (
      lastValid &&
      Math.floor(lastValid.getTime() / 60_000) === Math.floor(now.getTime() / 60_000)
    ) {
      return false;
    }
    return (
      matchCronField(minExpr, current.minute, 0, 59) &&
      matchCronField(hourExpr, current.hour, 0, 23) &&
      matchCronField(domExpr, current.day, 1, 31) &&
      matchCronField(monthExpr, current.month, 1, 12) &&
      matchCronField(dowExpr, current.dow, 0, 6)
    );
  }

  return false;
}
