import {
  CRONZIVO_API_VERSION,
  CRONZIVO_INTEGRATION_VERSION,
  type AuditView,
  type CronJobDefinition,
  type CronzivoConfig,
  type ExecutionDoc,
  type ExecutionSummaryView,
  type ExecutionView,
  type JobView,
  type LogView,
  type ScheduleDoc,
} from '@cronzivo/contract';
import { nextRunDate } from '../cron/cron';
import { toIso } from '../util';

export const cloneDefaults = (
  job: CronJobDefinition,
  row?: ScheduleDoc,
): ScheduleDoc => ({
  _id: row?._id ?? '',
  job_id: job.id,
  enabled: row?.enabled ?? true,
  cron_expression: row?.cron_expression ?? job.defaultExpression,
  timezone: row?.timezone ?? job.defaultTimezone,
  source: row?.source ?? 'default',
  version: row?.version ?? 1,
  updated_by: row?.updated_by ?? null,
  lock_execution_id: row?.lock_execution_id ?? null,
  lock_expires_at: row?.lock_expires_at ?? null,
  created_at: row?.created_at ?? new Date(0),
  updated_at: row?.updated_at ?? new Date(0),
});

export const nextRunFor = (row: ScheduleDoc): Date | null => {
  if (!row.enabled) return null;
  return nextRunDate(row.cron_expression, row.timezone);
};

export const executionSummary = (row: ExecutionDoc): ExecutionSummaryView => ({
  execution_id: row.execution_id,
  status: row.status,
  trigger: row.trigger,
  started_at: toIso(row.started_at) as string,
  finished_at: toIso(row.finished_at),
  duration_ms: row.duration_ms,
});

export const executionView = (row: ExecutionDoc): ExecutionView => ({
  execution_id: row.execution_id,
  job_id: row.job_id,
  trigger: row.trigger,
  triggered_by: row.triggered_by,
  status: row.status,
  started_at: toIso(row.started_at) as string,
  finished_at: toIso(row.finished_at),
  duration_ms: row.duration_ms,
  error_message: row.error_message,
  error: row.error_message ? { message: row.error_message } : null,
  summary: row.summary,
  ...(row.log_lines !== undefined ? { log_lines: row.log_lines } : {}),
  ...(row.warn_count !== undefined ? { warn_count: row.warn_count } : {}),
  ...(row.error_count !== undefined ? { error_count: row.error_count } : {}),
});

export const logView = (row: {
  seq: number;
  ts: Date;
  level: string;
  message: string;
  execution_id: string | null;
  data: Record<string, unknown> | null;
}): LogView => ({
  seq: row.seq,
  ts: toIso(row.ts) as string,
  level: row.level as LogView['level'],
  message: row.message,
  execution_id: row.execution_id,
  data: row.data,
});

export const auditView = (row: {
  _id: string;
  job_id: string;
  command: string;
  actor: AuditView['actor'];
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  bulk_id: string | null;
  request_id: string;
  outcome: AuditView['outcome'];
  error_code: string | null;
  ts: Date;
}): AuditView => ({
  id: row._id,
  job_id: row.job_id,
  command: row.command,
  actor: row.actor,
  before: row.before,
  after: row.after,
  bulk_id: row.bulk_id,
  request_id: row.request_id,
  outcome: row.outcome,
  error_code: row.error_code,
  ts: toIso(row.ts) as string,
});

export const buildJobView = (
  job: CronJobDefinition,
  row: ScheduleDoc,
  lastExecution: ExecutionDoc | null,
  running: boolean,
  queued: boolean,
): JobView => ({
  id: job.id,
  name: job.name,
  description: job.description,
  schedule: {
    expression: row.cron_expression,
    timezone: row.timezone,
    source: row.source === 'custom' ? 'custom' : 'default',
    default_expression: job.defaultExpression,
    default_timezone: job.defaultTimezone,
    version: row.version,
    updated_at: toIso(row.updated_at),
    updated_by: row.updated_by ?? null,
  },
  scheduling: row.enabled ? 'ACTIVE' : 'STOPPED',
  execution: running ? 'RUNNING' : 'IDLE',
  queued,
  next_run_at: toIso(nextRunFor(row)),
  last_execution: lastExecution ? executionSummary(lastExecution) : null,
  runtime: 'nodejs',
  scheduler: 'cron-parser',
  capabilities: job.capabilities,
});

export const buildCapabilities = () => ({
  integration_version: CRONZIVO_INTEGRATION_VERSION,
  api_version: CRONZIVO_API_VERSION,
  runtime: 'nodejs',
  scheduler: 'cron-parser',
  capabilities: {
    discovery: true,
    start: true,
    stop: true,
    run: true,
    update_schedule: true,
    schedule_dry_run: true,
    schedule_reset: true,
    bulk: true,
    execution_history: true,
    logs: true,
    audit: true,
    cancel_running: false,
    cron_seconds: false,
    executions_overview: false,
    stats: false,
  },
});

export const buildHealth = (
  started: boolean,
  fallback: boolean,
  jobsTotal: number,
  config: CronzivoConfig,
) => {
  const scheduler = started ? (fallback ? 'error' : 'running') : 'stopped';
  return {
    status: scheduler === 'running' && !fallback ? 'ok' : 'degraded',
    scheduler,
    jobs_total: jobsTotal,
    time: new Date().toISOString(),
    key_slots: {
      secondary_configured: Boolean(config.apiKeySecondary),
    },
    integration_version: CRONZIVO_INTEGRATION_VERSION,
    api_version: CRONZIVO_API_VERSION,
    runtime: 'nodejs',
    scheduler_library: 'cron-parser',
  };
};

