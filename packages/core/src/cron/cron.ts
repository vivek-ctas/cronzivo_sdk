import { CronExpressionParser } from 'cron-parser';

const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const TIMEZONE_ALIASES: Record<string, string> = {
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'US/Eastern': 'America/New_York',
  'US/Central': 'America/Chicago',
  'US/Mountain': 'America/Denver',
  'US/Pacific': 'America/Los_Angeles',
};

export type CronValidationFailure = 'INVALID_CRON' | 'INVALID_TIMEZONE';

export class CronValidationError extends Error {
  readonly code: CronValidationFailure;

  constructor(code: CronValidationFailure, message: string) {
    super(message);
    this.name = 'CronValidationError';
    this.code = code;
  }
}

export const normalizeTimezone = (timezone: string): string => {
  const trimmed = typeof timezone === 'string' ? timezone.trim() : '';
  if (!trimmed) {
    throw new CronValidationError('INVALID_TIMEZONE', 'Invalid timezone');
  }
  const normalized = TIMEZONE_ALIASES[trimmed] ?? trimmed;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: normalized }).format(new Date());
  } catch {
    throw new CronValidationError('INVALID_TIMEZONE', 'Invalid timezone');
  }
  return normalized;
};

export const normalizeCronExpression = (expression: string): string => {
  if (typeof expression !== 'string') {
    throw new CronValidationError('INVALID_CRON', 'Invalid cron expression');
  }
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new CronValidationError('INVALID_CRON', 'Invalid cron expression');
  }
  const lowered = trimmed.toLowerCase();
  const normalized = MACROS[lowered] ?? trimmed;
  if (normalized.startsWith('@')) {
    throw new CronValidationError('INVALID_CRON', 'Invalid cron expression');
  }
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) {
    throw new CronValidationError(
      'INVALID_CRON',
      'Cron expression must have 5 fields',
    );
  }
  if (fields.some((field) => field.length === 0)) {
    throw new CronValidationError('INVALID_CRON', 'Invalid cron expression');
  }
  return fields.join(' ');
};

export const assertValidSchedule = (
  expression: string,
  timezone: string,
): { expression: string; timezone: string } => {
  const normalizedTimezone = normalizeTimezone(timezone);
  const normalizedExpression = normalizeCronExpression(expression);
  try {
    CronExpressionParser.parse(normalizedExpression, {
      tz: normalizedTimezone,
    });
  } catch {
    throw new CronValidationError('INVALID_CRON', 'Invalid cron expression');
  }
  return {
    expression: normalizedExpression,
    timezone: normalizedTimezone,
  };
};

export const nextRunDate = (
  expression: string,
  timezone: string,
  from: Date = new Date(),
): Date | null => {
  try {
    const interval = CronExpressionParser.parse(expression, {
      tz: timezone,
      currentDate: from,
    });
    if (!interval.hasNext()) return null;
    return interval.next().toDate();
  } catch {
    return null;
  }
};

export const nextRunDates = (
  expression: string,
  timezone: string,
  count = 5,
  from: Date = new Date(),
): Date[] => {
  const interval = CronExpressionParser.parse(expression, {
    tz: timezone,
    currentDate: from,
  });
  const dates: Date[] = [];
  for (let index = 0; index < count; index += 1) {
    if (!interval.hasNext()) break;
    dates.push(interval.next().toDate());
  }
  return dates;
};
