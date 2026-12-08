import {
  DEFAULT_LOG_LINE_CAP,
  DEFAULT_LOG_MESSAGE_CAP,
  type CronJobDefinition,
  type CronJobLog,
  type CronStore,
  type CronzivoConfig,
  type LogDetailPolicy,
  type LogLevel,
  type WriteLogInput,
} from '@cronzivo/contract';
import { nextRunDate } from '../cron/cron';
import { sanitizeText } from '../util';

const FLUSH_BATCH_SIZE = 25;
const FLUSH_INTERVAL_MS = 1_000;
const FIVE_MINUTES_MS = 5 * 60 * 1_000;

export const resolveLogDetailPolicy = (
  job: CronJobDefinition,
  config: CronzivoConfig,
  expression: string,
  timezone: string,
): LogDetailPolicy => {
  if (job.logDetail) return job.logDetail;
  if (config.logDetail && config.logDetail !== 'auto') {
    return config.logDetail;
  }
  const first = nextRunDate(expression, timezone);
  const second = first
    ? nextRunDate(expression, timezone, new Date(first.getTime() + 1_000))
    : null;
  if (first && second && second.getTime() - first.getTime() <= FIVE_MINUTES_MS) {
    return 'failures';
  }
  return 'all';
};

const safeJsonString = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
};

export interface BufferedLogger {
  log: CronJobLog;
  pushSystem(
    level: LogLevel,
    message: string,
    data?: Record<string, unknown>,
  ): void;
  start(): void;
  flushFinal(status: 'SUCCESS' | 'FAILED'): Promise<{
    logLines: number;
    warnCount: number;
    errorCount: number;
  }>;
  dispose(): void;
}

export const createExecutionLogger = (options: {
  store: CronStore;
  onInternalError: (message: string) => void;
  jobId: string;
  executionId: string;
  policy: LogDetailPolicy;
}): BufferedLogger => {
  const { store, onInternalError, jobId, executionId, policy } = options;
  const pending: WriteLogInput[] = [];
  let timer: NodeJS.Timeout | null = null;
  let flushChain: Promise<void> | null = null;
  let seq = 0;
  let warnCount = 0;
  let errorCount = 0;
  let persistedCount = 0;
  let truncated = false;
  let hasWarnOrError = false;
  let closed = false;

  const writeBatch = async (batch: WriteLogInput[]): Promise<void> => {
    if (batch.length === 0) return;
    try {
      if (typeof store.writeLogs === 'function') {
        await store.writeLogs(batch);
      } else {
        for (const item of batch) {
          await store.writeLog(item);
        }
      }
      persistedCount += batch.length;
    } catch (error) {
      onInternalError(
        `[CRONZIVO] failed to write logs for ${jobId}: ${sanitizeText(error, 200)}`,
      );
    }
  };

  const enqueueWrite = (batch: WriteLogInput[]): Promise<void> => {
    const tracked = flushChain
      ? flushChain.then(() => writeBatch(batch))
      : writeBatch(batch);
    flushChain = tracked;
    return tracked;
  };

  const flushNow = (): Promise<void> => {
    if (pending.length === 0) return flushChain ?? Promise.resolve();
    const batch = pending.splice(0, pending.length);
    return enqueueWrite(batch);
  };

  const scheduleFlush = (): void => {
    if (timer || closed || policy !== 'all') return;
    timer = setTimeout(() => {
      timer = null;
      void flushNow();
    }, FLUSH_INTERVAL_MS);
    timer.unref();
  };

  const pushEntry = (
    level: LogLevel,
    message: string,
    data?: Record<string, unknown>,
    isSystem = false,
  ): void => {
    if (closed) return;
    if (!isSystem && policy === 'minimal') return;

    if (!isSystem && seq >= DEFAULT_LOG_LINE_CAP - 2) {
      if (!truncated) {
        truncated = true;
        seq += 1;
        pending.push({
          jobId,
          executionId,
          seq,
          level: 'INFO',
          message: `output truncated at ${DEFAULT_LOG_LINE_CAP} lines`,
          data: null,
          ts: new Date(),
        });
        if (policy === 'all') void flushNow();
      }
      return;
    }

    if (level === 'WARN') {
      warnCount += 1;
      hasWarnOrError = true;
    } else if (level === 'ERROR') {
      errorCount += 1;
      hasWarnOrError = true;
    }

    seq += 1;
    pending.push({
      jobId,
      executionId,
      seq,
      level,
      message: sanitizeText(message, DEFAULT_LOG_MESSAGE_CAP),
      data: data ?? null,
      ts: new Date(),
    });

    if (policy === 'all') {
      if (pending.length >= FLUSH_BATCH_SIZE) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        void flushNow();
      } else {
        scheduleFlush();
      }
    }
  };

  const logFn = (async (
    level: LogLevel,
    message: string,
    data?: Record<string, unknown>,
  ): Promise<void> => {
    pushEntry(level, message, data, false);
  }) as CronJobLog;

  logFn.info = (message: string, data?: Record<string, unknown>) =>
    logFn('INFO', message, data);
  logFn.warn = (message: string, data?: Record<string, unknown>) =>
    logFn('WARN', message, data);
  logFn.error = (message: string, data?: Record<string, unknown>) =>
    logFn('ERROR', message, data);
  logFn.json = (obj: unknown, level: LogLevel = 'INFO') =>
    logFn(level, safeJsonString(obj));

  return {
    log: logFn,
    pushSystem(level, message, data) {
      pushEntry(level, message, data, true);
    },
    start() {
      pushEntry('INFO', 'job started', undefined, true);
    },
    async flushFinal(status) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      closed = true;

      if (policy === 'failures' && status === 'SUCCESS' && !hasWarnOrError) {
        // Drop buffered detail lines on clean success; keep only system summary lines.
        const systemOnly = pending.filter(
          (item) =>
            item.message === 'job started' ||
            item.message === 'job completed' ||
            item.message === 'job failed',
        );
        pending.length = 0;
        pending.push(...systemOnly);
        warnCount = 0;
        errorCount = 0;
      }

      await flushNow();
      return {
        logLines: persistedCount,
        warnCount,
        errorCount,
      };
    },
    dispose() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      closed = true;
      pending.length = 0;
    },
  };
};
