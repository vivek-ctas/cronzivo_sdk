import crypto from 'node:crypto';
import type {
  CronJobDefinition,
  CronStore,
  CronzivoConfig,
  ExecutionTrigger,
  ManagementAuditContext,
  ScheduleDoc,
} from '@cronzivo/contract';
import { sanitizeText, summaryOf } from '../util';
import { runWithConsoleCapture } from './console-capture';
import {
  createExecutionLogger,
  resolveLogDetailPolicy,
} from './log-buffer';

export interface CronzivoLogger {
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

export interface RunningExecution {
  executionId: string;
  controller: AbortController;
  bulk: boolean;
}

export interface RunnerContext {
  config: CronzivoConfig;
  store: CronStore;
  logger: Required<CronzivoLogger>;
  running: Map<string, RunningExecution>;
  isStopping: () => boolean;
  ensureSchedule: (job: CronJobDefinition) => Promise<ScheduleDoc>;
  onBulkComplete: (jobId: string) => void;
}

export const newExecutionId = (): string => crypto.randomUUID();

export const safeLog = async (
  store: CronStore,
  logger: Required<CronzivoLogger>,
  jobId: string,
  executionId: string | null,
  level: 'INFO' | 'WARN' | 'ERROR',
  message: string,
  data?: Record<string, unknown>,
): Promise<void> => {
  try {
    await store.writeLog({
      jobId,
      executionId,
      level,
      message,
      data: data ?? null,
    });
  } catch (error) {
    logger.error(
      `[CRONZIVO] failed to write log for ${jobId}: ${sanitizeText(error, 200)}`,
    );
  }
};

export const safeAudit = async (
  store: CronStore,
  logger: Required<CronzivoLogger>,
  input: {
    jobId: string;
    command: string;
    outcome: 'SUCCESS' | 'FAILED' | 'REJECTED';
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
    errorCode?: string | null;
    bulkId?: string | null;
    context: ManagementAuditContext;
  },
): Promise<void> => {
  try {
    await store.writeAudit(input);
  } catch (error) {
    logger.error(
      `[CRONZIVO] failed to write audit for ${input.jobId}: ${sanitizeText(error, 200)}`,
    );
  }
};

export const writeSkipped = async (
  store: CronStore,
  logger: Required<CronzivoLogger>,
  jobId: string,
  executionId: string,
  trigger: ExecutionTrigger,
  triggeredBy: 'system' | 'cronzivo-panel',
  summary: string,
): Promise<void> => {
  try {
    await store.createExecution({
      jobId,
      executionId,
      trigger,
      triggeredBy,
      status: 'SKIPPED',
      summary,
    });
  } catch (error) {
    logger.error(
      `[CRONZIVO] failed to write skipped execution for ${jobId}: ${sanitizeText(error, 200)}`,
    );
  }
};

export const acquireLease = (
  store: CronStore,
  config: CronzivoConfig,
  jobId: string,
  executionId: string,
): Promise<boolean> => {
  const now = new Date();
  return store.acquireLease(
    jobId,
    executionId,
    now,
    new Date(now.getTime() + config.executionLeaseMs),
  );
};

export const releaseLease = async (
  store: CronStore,
  logger: Required<CronzivoLogger>,
  jobId: string,
  executionId: string,
): Promise<void> => {
  try {
    await store.releaseLease(jobId, executionId);
  } catch (error) {
    logger.error(
      `[CRONZIVO] failed to release lease for ${jobId}: ${sanitizeText(error, 200)}`,
    );
  }
};

export const executeAndFinish = async (
  rc: RunnerContext,
  job: CronJobDefinition,
  executionId: string,
  trigger: ExecutionTrigger,
  bulk: boolean,
): Promise<void> => {
  let startedAt = new Date();
  const controller = new AbortController();
  rc.running.set(job.id, { executionId, controller, bulk });

  const timeoutMs = job.timeoutMs ?? rc.config.defaultTimeoutMs;
  const timeoutLabel =
    timeoutMs < 60_000
      ? `${timeoutMs}ms`
      : `${Math.max(1, Math.round(timeoutMs / 60_000))} min`;
  let timeoutHandle: NodeJS.Timeout | undefined;

  const policy = resolveLogDetailPolicy(
    job,
    rc.config,
    job.defaultExpression,
    job.defaultTimezone,
  );
  const execLogger = createExecutionLogger({
    store: rc.store,
    onInternalError: (msg) => rc.logger.error(msg),
    jobId: job.id,
    executionId,
    policy,
  });

  const ctx = {
    jobId: job.id,
    executionId,
    trigger,
    signal: controller.signal,
    log: execLogger.log,
  };

  try {
    const existing = await rc.store.listExecutions({
      jobId: job.id,
      limit: 1,
      cursor: undefined,
    });
    const current = existing.items.find(
      (row) => row.execution_id === executionId,
    );
    if (current) startedAt = current.started_at;

    execLogger.start();
    const handlerPromise = runWithConsoleCapture(
      Boolean(job.captureConsole),
      (level, message) => {
        void execLogger.log(level, message);
      },
      () => Promise.resolve().then(() => job.handler(ctx)),
    );
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        controller.abort();
        reject(new Error(`Job timed out after ${timeoutLabel}`));
      }, timeoutMs);
      timeoutHandle.unref();
    });
    const result = await Promise.race([handlerPromise, timeoutPromise]);
    const summary = summaryOf(job.id, result);
    execLogger.pushSystem('INFO', 'job completed');
    const counts = await execLogger.flushFinal('SUCCESS');
    const duration = await rc.store.finishExecution({
      executionId,
      status: 'SUCCESS',
      startedAt,
      summary,
      logLines: counts.logLines,
      warnCount: counts.warnCount,
      errorCount: counts.errorCount,
    });
    rc.logger.info(`[CRONZIVO] ${job.id} completed in ${duration}ms`);
  } catch (error) {
    const message = sanitizeText(error, 500);
    execLogger.pushSystem('ERROR', 'job failed', { error: message });
    const counts = await execLogger.flushFinal('FAILED');
    let duration = 0;
    try {
      duration = await rc.store.finishExecution({
        executionId,
        status: 'FAILED',
        startedAt,
        errorMessage: message,
        logLines: counts.logLines,
        warnCount: counts.warnCount,
        errorCount: counts.errorCount,
      });
    } catch (finishError) {
      rc.logger.error(
        `[CRONZIVO] failed to finish execution ${executionId}: ${sanitizeText(finishError, 200)}`,
      );
    }
    rc.logger.error(`[CRONZIVO] ${job.id} failed in ${duration}ms: ${message}`);
  } finally {
    execLogger.dispose();
    if (timeoutHandle) clearTimeout(timeoutHandle);
    const current = rc.running.get(job.id);
    if (current?.executionId === executionId) rc.running.delete(job.id);
    await releaseLease(rc.store, rc.logger, job.id, executionId);
    if (bulk) rc.onBulkComplete(job.id);
  }
};

export const runScheduledJob = async (
  rc: RunnerContext,
  job: CronJobDefinition | undefined,
  jobId: string,
): Promise<void> => {
  if (!job || !job.capabilities.run || rc.isStopping()) return;
  try {
    await rc.ensureSchedule(job);
  } catch (error) {
    rc.logger.error(
      `[CRONZIVO] scheduled run could not load schedule for ${jobId}: ${sanitizeText(error, 200)}`,
    );
    return;
  }

  const executionId = newExecutionId();
  const acquired = await acquireLease(rc.store, rc.config, jobId, executionId);
  if (!acquired) {
    await writeSkipped(
      rc.store,
      rc.logger,
      jobId,
      executionId,
      'SCHEDULED',
      'system',
      'overlapping run skipped',
    );
    await safeLog(
      rc.store,
      rc.logger,
      jobId,
      executionId,
      'WARN',
      'scheduled run skipped: another execution holds the lease',
    );
    return;
  }

  try {
    await rc.store.createExecution({
      jobId,
      executionId,
      trigger: 'SCHEDULED',
      triggeredBy: 'system',
    });
  } catch (error) {
    await releaseLease(rc.store, rc.logger, jobId, executionId);
    throw error;
  }

  await executeAndFinish(rc, job, executionId, 'SCHEDULED', false);
};

