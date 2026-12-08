import type {
  BulkItemResult,
  BulkResult,
  CronJobDefinition,
  ManagementAuditContext,
  StartResult,
  StopResult,
} from '@cronzivo/contract';
import {
  bulkFailure,
  resolveBulkIds,
  summarizeBulk,
  type BulkQueueState,
  type QueuedRun,
} from '../runtime/bulk-queue';
import {
  acquireLease,
  executeAndFinish,
  newExecutionId,
  releaseLease,
  safeAudit,
  type RunnerContext,
} from '../runtime/runner';
import { sanitizeText } from '../util';

export interface BulkCommandDeps {
  rc: RunnerContext;
  state: BulkQueueState;
  jobs: Map<string, CronJobDefinition>;
  leaseHeld: (jobId: string) => Promise<boolean>;
  startJob: (
    jobId: string,
    audit: ManagementAuditContext,
    command: string,
  ) => Promise<StartResult>;
  stopJob: (
    jobId: string,
    audit: ManagementAuditContext,
    command: string,
  ) => Promise<StopResult>;
}

export const executeBulkStart = async (
  deps: BulkCommandDeps,
  input: { jobIds: unknown; audit: ManagementAuditContext },
): Promise<BulkResult> => {
  const ids = resolveBulkIds(deps.jobs, input.jobIds);
  const audit = { ...input.audit, bulkId: newExecutionId() };
  const results: BulkItemResult[] = [];
  for (const jobId of ids) {
    try {
      const result = await deps.startJob(jobId, audit, 'BULK_START');
      results.push({ job_id: jobId, ok: true, changed: result.changed });
    } catch (error) {
      results.push(bulkFailure(jobId, error));
    }
  }
  return summarizeBulk(results, 0);
};

export const executeBulkStop = async (
  deps: BulkCommandDeps,
  input: { jobIds: unknown; audit: ManagementAuditContext },
): Promise<BulkResult> => {
  const ids = resolveBulkIds(deps.jobs, input.jobIds);
  const audit = { ...input.audit, bulkId: newExecutionId() };
  const results: BulkItemResult[] = [];
  for (const jobId of ids) {
    try {
      const result = await deps.stopJob(jobId, audit, 'BULK_STOP');
      results.push({ job_id: jobId, ok: true, changed: result.changed });
    } catch (error) {
      results.push(bulkFailure(jobId, error));
    }
  }
  return summarizeBulk(results, 0);
};

export const executeBulkRun = async (
  deps: BulkCommandDeps,
  input: { jobIds: unknown; audit: ManagementAuditContext },
): Promise<BulkResult> => {
  const { rc, state } = deps;
  const ids = resolveBulkIds(deps.jobs, input.jobIds);
  const audit = { ...input.audit, bulkId: newExecutionId() };
  const results: BulkItemResult[] = [];
  let queued = 0;

  for (const jobId of ids) {
    const job = deps.jobs.get(jobId);
    if (!job) {
      await safeAudit(rc.store, rc.logger, {
        jobId,
        command: 'BULK_RUN',
        outcome: 'REJECTED',
        errorCode: 'JOB_NOT_FOUND',
        context: audit,
      });
      results.push({
        job_id: jobId,
        ok: false,
        code: 'JOB_NOT_FOUND',
        message: 'Unknown job id',
      });
      continue;
    }
    if (!job.capabilities.run) {
      await safeAudit(rc.store, rc.logger, {
        jobId,
        command: 'BULK_RUN',
        outcome: 'REJECTED',
        errorCode: 'JOB_NOT_RUNNABLE',
        context: audit,
      });
      results.push({
        job_id: jobId,
        ok: false,
        code: 'JOB_NOT_RUNNABLE',
        message: 'Job cannot be run on demand',
      });
      continue;
    }
    if (
      rc.running.has(jobId) ||
      state.queued.has(jobId) ||
      (await deps.leaseHeld(jobId))
    ) {
      await safeAudit(rc.store, rc.logger, {
        jobId,
        command: 'BULK_RUN',
        outcome: 'REJECTED',
        errorCode: 'JOB_ALREADY_RUNNING',
        context: audit,
      });
      results.push({
        job_id: jobId,
        ok: false,
        code: 'JOB_ALREADY_RUNNING',
        message: 'Job is already running',
      });
      continue;
    }

    await rc.ensureSchedule(job);
    const executionId = newExecutionId();
    const canStart = state.bulkRunning.size < rc.config.bulkRunConcurrency;
    if (!canStart) {
      const item: QueuedRun = { job, executionId, audit };
      state.queued.set(jobId, item);
      state.bulkQueue.push(item);
      queued += 1;
      await safeAudit(rc.store, rc.logger, {
        jobId,
        command: 'BULK_RUN',
        outcome: 'SUCCESS',
        after: { execution_id: executionId, status: 'QUEUED' },
        context: audit,
      });
      results.push({
        job_id: jobId,
        ok: true,
        execution_id: executionId,
        status: 'QUEUED',
      });
      continue;
    }

    const acquired = await acquireLease(rc.store, rc.config, jobId, executionId);
    if (!acquired) {
      await safeAudit(rc.store, rc.logger, {
        jobId,
        command: 'BULK_RUN',
        outcome: 'REJECTED',
        errorCode: 'JOB_ALREADY_RUNNING',
        context: audit,
      });
      results.push({
        job_id: jobId,
        ok: false,
        code: 'JOB_ALREADY_RUNNING',
        message: 'Job is already running',
      });
      continue;
    }
    try {
      await rc.store.createExecution({
        jobId,
        executionId,
        trigger: 'MANUAL',
        triggeredBy: 'cronzivo-panel',
      });
    } catch (error) {
      await releaseLease(rc.store, rc.logger, jobId, executionId);
      results.push(bulkFailure(jobId, error));
      continue;
    }

    state.bulkRunning.add(jobId);
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command: 'BULK_RUN',
      outcome: 'SUCCESS',
      after: { execution_id: executionId, status: 'RUNNING' },
      context: audit,
    });
    results.push({
      job_id: jobId,
      ok: true,
      execution_id: executionId,
      status: 'RUNNING',
    });
    void executeAndFinish(rc, job, executionId, 'MANUAL', true).catch(
      (error) => {
        rc.logger.error(
          `[CRONZIVO] bulk run wrapper failed for ${job.id}: ${sanitizeText(error, 200)}`,
        );
      },
    );
  }

  return summarizeBulk(results, queued);
};

