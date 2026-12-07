import type {
  BulkItemResult,
  BulkResult,
  CronJobDefinition,
  ManagementAuditContext,
} from '@cronzivo/contract';
import { CronzivoError, validationError } from '../errors';
import { sanitizeText } from '../util';
import {
  acquireLease,
  executeAndFinish,
  releaseLease,
  writeSkipped,
  type RunnerContext,
} from './runner';

export interface QueuedRun {
  job: CronJobDefinition;
  executionId: string;
  audit: ManagementAuditContext;
}

export interface BulkQueueState {
  queued: Map<string, QueuedRun>;
  bulkQueue: QueuedRun[];
  bulkRunning: Set<string>;
}

const SKIPPED_CODES = new Set(['JOB_ALREADY_RUNNING', 'JOB_NOT_RUNNABLE']);

export const resolveBulkIds = (
  jobs: Map<string, CronJobDefinition>,
  jobIds: unknown,
): string[] => {
  if (jobIds === undefined || jobIds === null) return [...jobs.keys()];
  if (!Array.isArray(jobIds)) {
    throw validationError('job_ids must be an array of strings or null');
  }
  if (jobIds.length === 0) throw validationError('job_ids must not be empty');
  const ids: string[] = [];
  for (const value of jobIds) {
    if (typeof value !== 'string') {
      throw validationError('job_ids must contain only strings');
    }
    if (!ids.includes(value)) ids.push(value);
  }
  return ids;
};

export const summarizeBulk = (
  results: BulkItemResult[],
  queued: number,
): BulkResult => {
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  for (const item of results) {
    if (item.ok) succeeded += 1;
    else if (item.code && SKIPPED_CODES.has(item.code)) skipped += 1;
    else failed += 1;
  }
  return {
    results,
    summary: { total: results.length, succeeded, failed, skipped, queued },
  };
};

export const bulkFailure = (jobId: string, error: unknown): BulkItemResult => {
  if (error instanceof CronzivoError) {
    return {
      job_id: jobId,
      ok: false,
      code: error.code,
      message: error.message,
    };
  }
  return {
    job_id: jobId,
    ok: false,
    code: 'INTERNAL_ERROR',
    message: 'Internal server error',
  };
};

export const dropQueuedOnShutdown = async (
  rc: RunnerContext,
  state: BulkQueueState,
): Promise<void> => {
  const queued = state.bulkQueue.splice(0);
  for (const item of queued) {
    state.queued.delete(item.job.id);
    try {
      await rc.store.createExecution({
        jobId: item.job.id,
        executionId: item.executionId,
        trigger: 'MANUAL',
        triggeredBy: 'cronzivo-panel',
        status: 'SKIPPED',
        summary: 'queued run dropped during shutdown',
      });
    } catch {
      // best effort only
    }
  }
  state.bulkRunning.clear();
};

export const drainBulkQueue = async (
  rc: RunnerContext,
  state: BulkQueueState,
  jobs: Map<string, CronJobDefinition>,
  leaseHeld: (jobId: string) => Promise<boolean>,
): Promise<void> => {
  while (
    !rc.isStopping() &&
    state.bulkRunning.size < rc.config.bulkRunConcurrency &&
    state.bulkQueue.length > 0
  ) {
    const item = state.bulkQueue.shift();
    if (!item) break;
    state.queued.delete(item.job.id);
    if (
      !jobs.has(item.job.id) ||
      rc.running.has(item.job.id) ||
      (await leaseHeld(item.job.id))
    ) {
      await writeSkipped(
        rc.store,
        rc.logger,
        item.job.id,
        item.executionId,
        'MANUAL',
        'cronzivo-panel',
        'queued run skipped: job unavailable or already running',
      );
      continue;
    }
    const acquired = await acquireLease(
      rc.store,
      rc.config,
      item.job.id,
      item.executionId,
    );
    if (!acquired) {
      await writeSkipped(
        rc.store,
        rc.logger,
        item.job.id,
        item.executionId,
        'MANUAL',
        'cronzivo-panel',
        'queued run skipped: lease unavailable',
      );
      continue;
    }
    try {
      await rc.store.createExecution({
        jobId: item.job.id,
        executionId: item.executionId,
        trigger: 'MANUAL',
        triggeredBy: 'cronzivo-panel',
      });
    } catch (error) {
      await releaseLease(rc.store, rc.logger, item.job.id, item.executionId);
      rc.logger.error(
        `[CRONZIVO] failed to start queued run for ${item.job.id}: ${sanitizeText(error, 200)}`,
      );
      continue;
    }
    state.bulkRunning.add(item.job.id);
    void executeAndFinish(rc, item.job, item.executionId, 'MANUAL', true).catch(
      (error) => {
        rc.logger.error(
          `[CRONZIVO] queued run wrapper failed for ${item.job.id}: ${sanitizeText(error, 200)}`,
        );
      },
    );
  }
};

