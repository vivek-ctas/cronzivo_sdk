import {
  DEFAULT_LOG_LINE_CAP,
  DEFAULT_LOG_MESSAGE_CAP,
  decodeCursor,
  encodeCursor,
  type AuditDoc,
  type AuditFilter,
  type CreateExecutionInput,
  type CronJobDefinition,
  type CronStore,
  type ExecutionDoc,
  type ExecutionFilter,
  type FinishExecutionInput,
  type LogDoc,
  type LogFilter,
  type Page,
  type ScheduleDoc,
  type WriteAuditInput,
  type WriteLogInput,
} from '@cronzivo/contract';
import { validationError } from '../errors';
import { sanitizeText } from '../util';

const cloneSchedule = (doc: ScheduleDoc): ScheduleDoc => ({ ...doc });
const cloneExecution = (doc: ExecutionDoc): ExecutionDoc => ({ ...doc });
const cloneLog = (doc: LogDoc): LogDoc => ({
  ...doc,
  data: doc.data ? { ...doc.data } : null,
});
const cloneAudit = (doc: AuditDoc): AuditDoc => ({
  ...doc,
  actor: { ...doc.actor },
  before: doc.before ? { ...doc.before } : null,
  after: doc.after ? { ...doc.after } : null,
});

const cursorPair = (cursor: string): [number, string] => {
  let parts: string[];
  try {
    parts = decodeCursor(cursor);
  } catch {
    throw validationError('Invalid cursor');
  }
  const ms = Number(parts[0]);
  const id = parts[1];
  if (!Number.isFinite(ms) || !id) throw validationError('Invalid cursor');
  return [ms, id];
};

const beforeCursor = (
  doc: { started_at?: Date; ts?: Date; _id: string },
  cursor: [number, string],
  field: 'started_at' | 'ts',
): boolean => {
  const date = doc[field];
  if (!date) return true;
  const ms = date.getTime();
  return ms < cursor[0] || (ms === cursor[0] && doc._id < cursor[1]);
};

const pageOf = <T>(
  rows: T[],
  limit: number,
  cursorOf: (row: T) => [number, string],
): Page<T> => {
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page,
    next_cursor:
      hasMore && last ? encodeCursor(cursorOf(last)) : null,
  };
};

/**
 * In-memory store with the same observable fields and ordering as the Mongo
 * store. Useful for tests, local development and fail-open fallbacks.
 */
export class MemoryCronStore implements CronStore {
  private schedules = new Map<string, ScheduleDoc>();
  private executions: ExecutionDoc[] = [];
  private logs: LogDoc[] = [];
  private audits: AuditDoc[] = [];
  private seq = 0;

  private nextId(): string {
    this.seq += 1;
    return String(this.seq).padStart(16, '0');
  }

  async init(): Promise<void> {}

  async close(): Promise<void> {}

  async seedSchedules(jobs: readonly CronJobDefinition[]): Promise<void> {
    const now = new Date();
    for (const job of jobs) {
      if (this.schedules.has(job.id)) continue;
      const row: ScheduleDoc = {
        _id: this.nextId(),
        job_id: job.id,
        enabled: true,
        cron_expression: job.defaultExpression,
        timezone: job.defaultTimezone,
        source: 'default',
        version: 1,
        updated_by: null,
        lock_execution_id: null,
        lock_expires_at: null,
        created_at: now,
        updated_at: now,
      };
      this.schedules.set(job.id, row);
    }
  }

  async getSchedule(jobId: string): Promise<ScheduleDoc | null> {
    const row = this.schedules.get(jobId);
    return row ? cloneSchedule(row) : null;
  }

  async listSchedules(jobIds: readonly string[]): Promise<ScheduleDoc[]> {
    return jobIds
      .map((jobId) => this.schedules.get(jobId))
      .filter((row): row is ScheduleDoc => Boolean(row))
      .map(cloneSchedule);
  }

  async setScheduleEnabled(
    jobId: string,
    enabled: boolean,
  ): Promise<ScheduleDoc | null> {
    const row = this.schedules.get(jobId);
    if (!row) return null;
    row.enabled = enabled;
    row.updated_at = new Date();
    return cloneSchedule(row);
  }

  async updateSchedule(
    jobId: string,
    patch: Pick<
      ScheduleDoc,
      'cron_expression' | 'timezone' | 'source' | 'updated_by'
    > & { expectedVersion?: number },
  ): Promise<ScheduleDoc | null> {
    const row = this.schedules.get(jobId);
    if (!row) return null;
    if (
      patch.expectedVersion !== undefined &&
      patch.expectedVersion !== row.version
    ) {
      return null;
    }
    row.cron_expression = patch.cron_expression;
    row.timezone = patch.timezone;
    row.source = patch.source;
    row.updated_by = patch.updated_by;
    row.version += 1;
    row.updated_at = new Date();
    return cloneSchedule(row);
  }

  async acquireLease(
    jobId: string,
    executionId: string,
    now: Date,
    expiresAt: Date,
  ): Promise<boolean> {
    const row = this.schedules.get(jobId);
    if (!row) return false;
    const free =
      row.lock_execution_id === null ||
      row.lock_expires_at === null ||
      row.lock_expires_at.getTime() <= now.getTime();
    if (!free) return false;
    row.lock_execution_id = executionId;
    row.lock_expires_at = expiresAt;
    row.updated_at = new Date();
    return true;
  }

  async releaseLease(jobId: string, executionId: string): Promise<void> {
    const row = this.schedules.get(jobId);
    if (!row || row.lock_execution_id !== executionId) return;
    row.lock_execution_id = null;
    row.lock_expires_at = null;
    row.updated_at = new Date();
  }

  async isLeaseHeld(jobId: string, now: Date): Promise<boolean> {
    const row = this.schedules.get(jobId);
    return Boolean(
      row?.lock_execution_id &&
        row.lock_expires_at &&
        row.lock_expires_at.getTime() > now.getTime(),
    );
  }

  async createExecution(input: CreateExecutionInput): Promise<ExecutionDoc> {
    const now = new Date();
    const skipped = input.status === 'SKIPPED';
    const row: ExecutionDoc = {
      _id: this.nextId(),
      execution_id: input.executionId,
      job_id: input.jobId,
      trigger: input.trigger,
      triggered_by: input.triggeredBy,
      status: input.status ?? 'RUNNING',
      started_at: now,
      finished_at: skipped ? now : null,
      duration_ms: skipped ? 0 : null,
      error_message: null,
      summary: input.summary ? sanitizeText(input.summary, 500) : null,
      created_at: now,
      updated_at: now,
    };
    this.executions.push(row);
    return cloneExecution(row);
  }

  async finishExecution(input: FinishExecutionInput): Promise<number> {
    const row = this.executions.find(
      (execution) => execution.execution_id === input.executionId,
    );
    const finishedAt = new Date();
    const duration = Math.max(
      0,
      finishedAt.getTime() - input.startedAt.getTime(),
    );
    if (row) {
      row.status = input.status;
      row.finished_at = finishedAt;
      row.duration_ms = duration;
      row.summary = input.summary ? sanitizeText(input.summary, 500) : null;
      row.error_message = input.errorMessage
        ? sanitizeText(input.errorMessage, 500)
        : null;
      if (input.logLines !== undefined) row.log_lines = input.logLines;
      if (input.warnCount !== undefined) row.warn_count = input.warnCount;
      if (input.errorCount !== undefined) row.error_count = input.errorCount;
      row.updated_at = finishedAt;
    }
    return duration;
  }

  async getLastExecutions(
    jobIds: readonly string[],
  ): Promise<Map<string, ExecutionDoc>> {
    const map = new Map<string, ExecutionDoc>();
    for (const jobId of jobIds) {
      const candidates = this.executions
        .filter((row) => row.job_id === jobId)
        .sort((a, b) => {
          const diff = b.started_at.getTime() - a.started_at.getTime();
          return diff !== 0 ? diff : b._id.localeCompare(a._id);
        });
      const latest = candidates[0];
      if (latest) map.set(jobId, cloneExecution(latest));
    }
    return map;
  }

  async listExecutions(
    filter: ExecutionFilter,
  ): Promise<Page<ExecutionDoc>> {
    const cursor = filter.cursor ? cursorPair(filter.cursor) : null;
    const rows = this.executions
      .filter((row) => row.job_id === filter.jobId)
      .filter((row) => !filter.status || row.status === filter.status)
      .filter((row) => !filter.trigger || row.trigger === filter.trigger)
      .filter((row) => !filter.from || row.started_at >= filter.from)
      .filter((row) => !filter.to || row.started_at <= filter.to)
      .filter((row) => !cursor || beforeCursor(row, cursor, 'started_at'))
      .sort((a, b) => {
        const diff = b.started_at.getTime() - a.started_at.getTime();
        return diff !== 0 ? diff : b._id.localeCompare(a._id);
      })
      .map(cloneExecution);
    return pageOf(rows, filter.limit, (row) => [
      row.started_at.getTime(),
      row._id,
    ]);
  }

  private appendLogSync(input: WriteLogInput): void {
    let seq = input.seq ?? 0;
    if (input.executionId && input.seq === undefined) {
      const latest = this.logs
        .filter((row) => row.execution_id === input.executionId)
        .sort((a, b) => b.seq - a.seq)[0];
      seq = (latest?.seq ?? 0) + 1;
    }
    if (input.executionId && seq > DEFAULT_LOG_LINE_CAP) return;
    const now = input.ts ?? new Date();
    this.logs.push({
      _id: this.nextId(),
      job_id: input.jobId,
      execution_id: input.executionId ?? null,
      seq,
      level: input.level,
      message: sanitizeText(input.message, DEFAULT_LOG_MESSAGE_CAP),
      data: input.data ?? null,
      ts: now,
      created_at: now,
      updated_at: now,
    });
  }

  async writeLog(input: WriteLogInput): Promise<void> {
    this.appendLogSync(input);
  }

  async writeLogs(inputs: readonly WriteLogInput[]): Promise<void> {
    for (const input of inputs) {
      this.appendLogSync(input);
    }
  }

  async listLogs(filter: LogFilter): Promise<Page<LogDoc>> {
    const cursor = filter.cursor ? cursorPair(filter.cursor) : null;
    const rows = this.logs
      .filter((row) => row.job_id === filter.jobId)
      .filter(
        (row) => !filter.executionId || row.execution_id === filter.executionId,
      )
      .filter((row) => !filter.level || row.level === filter.level)
      .filter((row) => !cursor || beforeCursor(row, cursor, 'ts'))
      .sort((a, b) => {
        const diff = b.ts.getTime() - a.ts.getTime();
        return diff !== 0 ? diff : b._id.localeCompare(a._id);
      })
      .map(cloneLog);
    return pageOf(rows, filter.limit, (row) => [row.ts.getTime(), row._id]);
  }

  async writeAudit(input: WriteAuditInput): Promise<void> {
    const now = new Date();
    this.audits.push({
      _id: this.nextId(),
      job_id: input.jobId,
      command: input.command,
      actor: {
        source: input.context.source ?? 'cronzivo-panel',
        token_jti: input.context.tokenJti ?? null,
        ip: input.context.ip || null,
        user_agent: input.context.userAgent ?? null,
      },
      before: input.before ?? null,
      after: input.after ?? null,
      bulk_id: input.bulkId ?? input.context.bulkId ?? null,
      request_id: input.context.requestId,
      outcome: input.outcome,
      error_code: input.errorCode ?? null,
      ts: now,
      created_at: now,
      updated_at: now,
    });
  }

  async listAudit(filter: AuditFilter): Promise<Page<AuditDoc>> {
    const cursor = filter.cursor ? cursorPair(filter.cursor) : null;
    const rows = this.audits
      .filter((row) => !filter.jobId || row.job_id === filter.jobId)
      .filter((row) => !filter.command || row.command === filter.command)
      .filter((row) => !filter.outcome || row.outcome === filter.outcome)
      .filter((row) => !filter.from || row.ts >= filter.from)
      .filter((row) => !filter.to || row.ts <= filter.to)
      .filter((row) => !cursor || beforeCursor(row, cursor, 'ts'))
      .sort((a, b) => {
        const diff = b.ts.getTime() - a.ts.getTime();
        return diff !== 0 ? diff : b._id.localeCompare(a._id);
      })
      .map(cloneAudit);
    return pageOf(rows, filter.limit, (row) => [row.ts.getTime(), row._id]);
  }
}
