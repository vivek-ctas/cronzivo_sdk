export const toIso = (
  value: Date | string | null | undefined,
): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

export const sanitizeText = (value: unknown, max = 500): string => {
  const raw =
    value instanceof Error
      ? value.message
      : typeof value === 'string'
        ? value
        : String(value ?? '');
  return raw
    .replace(
      /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
      '[redacted-token]',
    )
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
};

export const summaryOf = (jobId: string, result: unknown): string => {
  if (typeof result === 'string') return sanitizeText(result, 500);
  if (typeof result === 'number' || typeof result === 'boolean') {
    return String(result);
  }
  if (result && typeof result === 'object') {
    try {
      return sanitizeText(JSON.stringify(result), 500);
    } catch {
      return `${jobId} completed`;
    }
  }
  return `${jobId} completed`;
};

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
