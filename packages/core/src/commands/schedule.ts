import type {
  CronJobDefinition,
  JobView,
  ManagementAuditContext,
  SchedulePreview,
} from '@cronzivo/contract';
import { assertValidSchedule, nextRunDates } from '../cron/cron';
import {
  CronzivoError,
  capabilityNotSupported,
  jobNotFound,
  mapCronValidation,
} from '../errors';
import { safeAudit, type RunnerContext } from '../runtime/runner';
import { sanitizeText } from '../util';

export interface ScheduleCommandDeps {
  rc: RunnerContext;
  findJob: (jobId: string) => CronJobDefinition | undefined;
  reconcile: () => Promise<void>;
  getJob: (jobId: string) => Promise<JobView>;
}

export const buildScheduleDryRun = (
  expression: string,
  timezone: string,
): SchedulePreview => {
  const validated = assertValidSchedule(expression, timezone);
  return {
    valid: true,
    normalized_expression: validated.expression,
    expression: String(expression).trim(),
    timezone: validated.timezone,
    next_runs: nextRunDates(
      validated.expression,
      validated.timezone,
      5,
    ).map((date) => date.toISOString()),
  };
};

export const executeUpdateSchedule = async (
  deps: ScheduleCommandDeps,
  jobId: string,
  input: {
    expression: string;
    timezone: string;
    expectedVersion?: number;
    dryRun: boolean;
  },
  audit: ManagementAuditContext,
): Promise<JobView | SchedulePreview> => {
  const { rc } = deps;
  const job = deps.findJob(jobId);
  if (!job) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command: 'SCHEDULE_UPDATE',
      outcome: 'REJECTED',
      errorCode: 'JOB_NOT_FOUND',
      context: audit,
    });
    throw jobNotFound();
  }
  if (!job.capabilities.update_schedule) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command: 'SCHEDULE_UPDATE',
      outcome: 'REJECTED',
      errorCode: 'CAPABILITY_NOT_SUPPORTED',
      context: audit,
    });
    throw capabilityNotSupported();
  }

  let validated: { expression: string; timezone: string };
  try {
    validated = assertValidSchedule(input.expression, input.timezone);
  } catch (error) {
    const mapped = mapCronValidation(error);
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command: 'SCHEDULE_UPDATE',
      outcome: 'REJECTED',
      errorCode: mapped.code,
      context: audit,
    });
    throw mapped;
  }

  if (input.dryRun) {
    return buildScheduleDryRun(validated.expression, validated.timezone);
  }

  const row = await rc.ensureSchedule(job);
  const before = {
    expression: row.cron_expression,
    timezone: row.timezone,
    version: row.version,
  };
  if (
    input.expectedVersion !== undefined &&
    input.expectedVersion !== row.version
  ) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command: 'SCHEDULE_UPDATE',
      outcome: 'REJECTED',
      errorCode: 'VERSION_CONFLICT',
      before,
      after: { code: 'VERSION_CONFLICT' },
      context: audit,
    });
    throw new CronzivoError(
      409,
      'VERSION_CONFLICT',
      'Schedule version does not match',
      {
        expected_version: input.expectedVersion,
        actual_version: row.version,
      },
    );
  }

  const updated = await rc.store.updateSchedule(job.id, {
    cron_expression: validated.expression,
    timezone: validated.timezone,
    source: 'custom',
    updated_by: 'cronzivo-panel',
    expectedVersion: input.expectedVersion,
  });
  if (!updated) {
    const conflict = new CronzivoError(
      409,
      'VERSION_CONFLICT',
      'Schedule version does not match',
    );
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command: 'SCHEDULE_UPDATE',
      outcome: 'REJECTED',
      errorCode: 'VERSION_CONFLICT',
      before,
      context: audit,
    });
    throw conflict;
  }

  try {
    await deps.reconcile();
  } catch (error) {
    await rc.store.updateSchedule(job.id, {
      cron_expression: before.expression,
      timezone: before.timezone,
      source: row.source,
      updated_by: row.updated_by,
    });
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command: 'SCHEDULE_UPDATE',
      outcome: 'FAILED',
      errorCode: 'SCHEDULER_APPLY_FAILED',
      before,
      context: audit,
    });
    rc.logger.error(
      `[CRONZIVO] schedule apply failed for ${job.id}: ${sanitizeText(error, 200)}`,
    );
    throw new CronzivoError(
      500,
      'SCHEDULER_APPLY_FAILED',
      'Schedule was persisted but the scheduler apply failed',
    );
  }

  await safeAudit(rc.store, rc.logger, {
    jobId,
    command: 'SCHEDULE_UPDATE',
    outcome: 'SUCCESS',
    before,
    after: {
      expression: validated.expression,
      timezone: validated.timezone,
      version: updated.version,
    },
    context: audit,
  });
  return deps.getJob(job.id);
};

export const executeResetSchedule = async (
  deps: ScheduleCommandDeps,
  jobId: string,
  audit: ManagementAuditContext,
): Promise<JobView> => {
  const { rc } = deps;
  const job = deps.findJob(jobId);
  if (!job) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command: 'SCHEDULE_UPDATE',
      outcome: 'REJECTED',
      errorCode: 'JOB_NOT_FOUND',
      context: audit,
    });
    throw jobNotFound();
  }
  if (!job.capabilities.update_schedule) {
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command: 'SCHEDULE_UPDATE',
      outcome: 'REJECTED',
      errorCode: 'CAPABILITY_NOT_SUPPORTED',
      context: audit,
    });
    throw capabilityNotSupported();
  }
  const row = await rc.ensureSchedule(job);
  const before = {
    expression: row.cron_expression,
    timezone: row.timezone,
    version: row.version,
  };
  const updated = await rc.store.updateSchedule(job.id, {
    cron_expression: job.defaultExpression,
    timezone: job.defaultTimezone,
    source: 'default',
    updated_by: 'cronzivo-panel',
  });
  if (!updated) throw jobNotFound();
  try {
    await deps.reconcile();
  } catch {
    await rc.store.updateSchedule(job.id, {
      cron_expression: before.expression,
      timezone: before.timezone,
      source: row.source,
      updated_by: row.updated_by,
    });
    await safeAudit(rc.store, rc.logger, {
      jobId,
      command: 'SCHEDULE_UPDATE',
      outcome: 'FAILED',
      errorCode: 'SCHEDULER_APPLY_FAILED',
      before,
      context: audit,
    });
    throw new CronzivoError(
      500,
      'SCHEDULER_APPLY_FAILED',
      'Schedule was persisted but the scheduler apply failed',
    );
  }
  await safeAudit(rc.store, rc.logger, {
    jobId,
    command: 'SCHEDULE_UPDATE',
    outcome: 'SUCCESS',
    before,
    after: {
      expression: job.defaultExpression,
      timezone: job.defaultTimezone,
      version: updated.version,
    },
    context: audit,
  });
  return deps.getJob(job.id);
};

