import { ObjectId, type Document } from 'mongodb';
import {
  decodeCursor,
  encodeCursor,
  type AuditDoc,
  type ExecutionDoc,
  type LogDoc,
  type Page,
  type ScheduleDoc,
} from '@cronzivo/contract';
import { CronzivoError } from '@cronzivo/core';

export const COLLECTIONS = {
  schedules: 'tbl_cron_schedules',
  executions: 'tbl_cron_executions',
  logs: 'tbl_cron_job_logs',
  audits: 'tbl_cron_management_audits',
} as const;

export type Doc = Document & { _id: ObjectId };

const idOf = (doc: { _id: ObjectId | string }): string => String(doc._id);

const assertCursorId = (id: string): ObjectId => {
  if (!ObjectId.isValid(id)) {
    throw new CronzivoError(400, 'VALIDATION_ERROR', 'Invalid cursor');
  }
  return new ObjectId(id);
};

export const cursorOf = (cursor: string): [Date, ObjectId | string] => {
  let parts: string[];
  try {
    parts = decodeCursor(cursor);
  } catch {
    throw new CronzivoError(400, 'VALIDATION_ERROR', 'Invalid cursor');
  }
  const ms = Number(parts[0]);
  const id = parts[1];
  if (!Number.isFinite(ms) || !id) {
    throw new CronzivoError(400, 'VALIDATION_ERROR', 'Invalid cursor');
  }
  return [new Date(ms), assertCursorId(id)];
};

export const pageOf = <T>(
  rows: T[],
  limit: number,
  cursorOfRow: (row: T) => [number, string],
): Page<T> => {
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page,
    next_cursor: hasMore && last ? encodeCursor(cursorOfRow(last)) : null,
  };
};

export const scheduleDoc = (doc: Doc): ScheduleDoc => ({
  _id: idOf(doc),
  job_id: String(doc.job_id),
  enabled: Boolean(doc.enabled),
  cron_expression: String(doc.cron_expression),
  timezone: String(doc.timezone),
  source: doc.source === 'custom' ? 'custom' : 'default',
  version: Number(doc.version ?? 1),
  updated_by: doc.updated_by ?? null,
  lock_execution_id: doc.lock_execution_id ?? null,
  lock_expires_at: doc.lock_expires_at ?? null,
  created_at: doc.created_at ?? new Date(0),
  updated_at: doc.updated_at ?? new Date(0),
});

export const executionDoc = (doc: Doc): ExecutionDoc => ({
  _id: idOf(doc),
  execution_id: String(doc.execution_id),
  job_id: String(doc.job_id),
  trigger: doc.trigger === 'MANUAL' ? 'MANUAL' : 'SCHEDULED',
  triggered_by:
    doc.triggered_by === 'cronzivo-panel' ? 'cronzivo-panel' : 'system',
  status: doc.status ?? 'RUNNING',
  started_at: doc.started_at ?? new Date(0),
  finished_at: doc.finished_at ?? null,
  duration_ms: doc.duration_ms ?? null,
  error_message: doc.error_message ?? null,
  summary: doc.summary ?? null,
  ...(typeof doc.log_lines === 'number' ? { log_lines: doc.log_lines } : {}),
  ...(typeof doc.warn_count === 'number' ? { warn_count: doc.warn_count } : {}),
  ...(typeof doc.error_count === 'number' ? { error_count: doc.error_count } : {}),
  created_at: doc.created_at ?? new Date(0),
  updated_at: doc.updated_at ?? new Date(0),
});

export const logDoc = (doc: Doc): LogDoc => ({
  _id: idOf(doc),
  job_id: String(doc.job_id),
  execution_id: doc.execution_id ?? null,
  seq: Number(doc.seq ?? 0),
  level: doc.level ?? 'INFO',
  message: String(doc.message ?? ''),
  data: doc.data ?? null,
  ts: doc.ts ?? new Date(0),
  created_at: doc.created_at ?? new Date(0),
  updated_at: doc.updated_at ?? new Date(0),
});

export const auditDoc = (doc: Doc): AuditDoc => ({
  _id: idOf(doc),
  job_id: String(doc.job_id),
  command: String(doc.command),
  actor: {
    source: doc.actor?.source ?? 'cronzivo-panel',
    token_jti: doc.actor?.token_jti ?? null,
    ip: doc.actor?.ip ?? null,
    user_agent: doc.actor?.user_agent ?? null,
  },
  before: doc.before ?? null,
  after: doc.after ?? null,
  bulk_id: doc.bulk_id ?? null,
  request_id: String(doc.request_id ?? ''),
  outcome: doc.outcome ?? 'SUCCESS',
  error_code: doc.error_code ?? null,
  ts: doc.ts ?? new Date(0),
  created_at: doc.created_at ?? new Date(0),
  updated_at: doc.updated_at ?? new Date(0),
});

export const databaseNameFromUri = (uri: string): string => {
  try {
    return new URL(uri).pathname.replace(/^\//, '');
  } catch {
    return '';
  }
};

export const assertTestMongoUri = (uri: string): string => {
  const name = databaseNameFromUri(uri);
  if (!/test/i.test(name)) {
    throw new Error(
      `[cronzivo] refusing to use non-test MongoDB database "${name || '(none)'}"`,
    );
  }
  return name;
};
