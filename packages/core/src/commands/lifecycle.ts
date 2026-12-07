import type {
  CronJobDefinition,
  ManagementAuditContext,
  RunAccepted,
  StartResult,
  StopResult,
} from '@cronzivo/contract';
import {
  CronzivoError,
  capabilityNotSupported,
  jobNotFound,
} from '../errors';
import {
  acquireLease,
  executeAndFinish,
  newExecutionId,
  releaseLease,
  safeAudit,
  type RunnerContext,
} from '../runtime/runner';
import { sanitizeText, toIso } from '../util';
import { nextRunFor } from '../views/view-mappers';

export interface LifecycleDeps {
  rc: RunnerContext;
  findJob: (jobId: string) => CronJobDefinition | undefined;
  isQueued: (jobId: string) => boolean;
  leaseHeld: (jobId: string) => Promise<boolean>;
  reconcile: () => Promise<void>;
}

export const executeStartJob = async (
  deps: LifecycleDeps,
  jobId: string,
  audit: ManagementAuditContext,
  command = 'START',
): Promise<StartResult> => {
  const { rc } = deps;
  const job = deps.findJob(jobId);
  if (!job) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command,
      outcome: 'REJECTED',
      errorCode: 'JOB_NOT_FOUND',
      context: audit,
    });
    throw jobNotFound();
  }
  if (!job.capabilities.start) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command,
      outcome: 'REJECTED',
      errorCode: 'CAPABILITY_NOT_SUPPORTED',
      context: audit,
    });
    throw capabilityNotSupported();
  }
  let row = await rc.ensureSchedule(job);
  const before = {
    enabled: row.enabled,
    expression: row.cron_expression,
    timezone: row.timezone,
    version: row.version,
  };
  if (row.enabled) {
    const result: StartResult = {
      id: job.id,
      scheduling: 'ACTIVE',
      changed: false,
      next_run_at: toIso(nextRunFor(row)),
    };
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command,
      outcome: 'SUCCESS',
      before,
      after: before,
      context: audit,
    });
    return result;
  }

  const enabled = await rc.store.setScheduleEnabled(job.id, true);
  if (!enabled) throw jobNotFound();
  row = enabled;
  try {
    await deps.reconcile();
  } catch (error) {
    await rc.store.setScheduleEnabled(job.id, before.enabled);
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command,
      outcome: 'FAILED',
      errorCode: 'SCHEDULER_APPLY_FAILED',
      before,
      context: audit,
    });
    rc.logger.error(
      `[CRONZIVO] start apply failed for ${job.id}: ${sanitizeText(error, 200)}`,
    );
    throw new CronzivoError(
      500,
      'SCHEDULER_APPLY_FAILED',
      'Schedule was persisted but the scheduler apply failed',
    );
  }
  const result: StartResult = {
    id: job.id,
    scheduling: 'ACTIVE',
    changed: true,
    next_run_at: toIso(nextRunFor(row)),
  };
  await safeAudit(rc.store, rc.logger, {
    jobId,
    command,
    outcome: 'SUCCESS',
    before,
    after: { ...before, enabled: true },
    context: audit,
  });
  return result;
};

export const executeStopJob = async (
  deps: LifecycleDeps,
  jobId: string,
  audit: ManagementAuditContext,
  command = 'STOP',
): Promise<StopResult> => {
  const { rc } = deps;
  const job = deps.findJob(jobId);
  if (!job) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command,
      outcome: 'REJECTED',
      errorCode: 'JOB_NOT_FOUND',
      context: audit,
    });
    throw jobNotFound();
  }
  if (!job.capabilities.stop) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command,
      outcome: 'REJECTED',
      errorCode: 'CAPABILITY_NOT_SUPPORTED',
      context: audit,
    });
    throw capabilityNotSupported();
  }
  let row = await rc.ensureSchedule(job);
  const before = {
    enabled: row.enabled,
    expression: row.cron_expression,
    timezone: row.timezone,
    version: row.version,
  };
  const executionInProgress =
    rc.running.has(job.id) || (await deps.leaseHeld(job.id));
  if (!row.enabled) {
    const result: StopResult = {
      id: job.id,
      scheduling: 'STOPPED',
      changed: false,
      execution_in_progress: executionInProgress,
    };
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command,
      outcome: 'SUCCESS',
      before,
      after: before,
      context: audit,
    });
    return result;
  }

  const disabled = await rc.store.setScheduleEnabled(job.id, false);
  if (!disabled) throw jobNotFound();
  row = disabled;
  try {
    await deps.reconcile();
  } catch (error) {
    await rc.store.setScheduleEnabled(job.id, before.enabled);
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command,
      outcome: 'FAILED',
      errorCode: 'SCHEDULER_APPLY_FAILED',
      before,
      context: audit,
    });
    rc.logger.error(
      `[CRONZIVO] stop apply failed for ${job.id}: ${sanitizeText(error, 200)}`,
    );
    throw new CronzivoError(
      500,
      'SCHEDULER_APPLY_FAILED',
      'Schedule was persisted but the scheduler apply failed',
    );
  }
  const result: StopResult = {
    id: job.id,
    scheduling: 'STOPPED',
    changed: true,
    execution_in_progress: executionInProgress,
  };
  await safeAudit(rc.store, rc.logger, {
    jobId,
    command,
    outcome: 'SUCCESS',
    before,
    after: { ...before, enabled: false },
    context: audit,
  });
  return result;
};

export const executeRunManual = async (
  deps: LifecycleDeps,
  jobId: string,
  audit: ManagementAuditContext,
  command = 'RUN',
): Promise<RunAccepted> => {
  const { rc } = deps;
  const job = deps.findJob(jobId);
  if (!job) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command,
      outcome: 'REJECTED',
      errorCode: 'JOB_NOT_FOUND',
      context: audit,
    });
    throw jobNotFound();
  }
  if (!job.capabilities.run) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command,
      outcome: 'REJECTED',
      errorCode: 'JOB_NOT_RUNNABLE',
      context: audit,
    });
    throw new CronzivoError(422, 'JOB_NOT_RUNNABLE', 'Job cannot be run on demand');
  }
  await rc.ensureSchedule(job);
  if (
    rc.running.has(job.id) ||
    deps.isQueued(job.id) ||
    (await deps.leaseHeld(job.id))
  ) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command,
      outcome: 'REJECTED',
      errorCode: 'JOB_ALREADY_RUNNING',
      after: { code: 'JOB_ALREADY_RUNNING' },
      context: audit,
    });
    throw new CronzivoError(409, 'JOB_ALREADY_RUNNING', 'Job is already running');
  }

  const executionId = newExecutionId();
  const acquired = await acquireLease(rc.store, rc.config, job.id, executionId);
  if (!acquired) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command,
      outcome: 'REJECTED',
      errorCode: 'JOB_ALREADY_RUNNING',
      after: { code: 'JOB_ALREADY_RUNNING' },
      context: audit,
    });
    throw new CronzivoError(409, 'JOB_ALREADY_RUNNING', 'Job is already running');
  }

  try {
    await rc.store.createExecution({
      jobId: job.id,
      executionId,
      trigger: 'MANUAL',
      triggeredBy: 'cronzivo-panel',
    });
  } catch (error) {
    await releaseLease(rc.store, rc.logger, job.id, executionId);
    throw error;
  }

  const acceptedAt = new Date().toISOString();
  await safeAudit(rc.store, rc.logger, {
    jobId,
    command,
    outcome: 'SUCCESS',
    after: { execution_id: executionId, trigger: 'MANUAL' },
    context: audit,
  });
  void executeAndFinish(rc, job, executionId, 'MANUAL', false).catch((error) => {
    rc.logger.error(
      `[CRONZIVO] manual run wrapper failed for ${job.id}: ${sanitizeText(error, 200)}`,
    );
  });
  return {
    job_id: job.id,
    execution_id: executionId,
    status: 'RUNNING',
    accepted_at: acceptedAt,
  };
};

