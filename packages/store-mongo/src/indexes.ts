import type { Collection, Db, IndexSpecification } from 'mongodb';
import { COLLECTIONS, type Doc } from './mappers';

export interface MongoRetentionOptions {
  executionRetentionDays?: number;
  logRetentionDays?: number;
  auditRetentionDays?: number;
}

const createIndexSafe = async (
  collection: Collection<Doc>,
  keys: IndexSpecification,
  options: Record<string, unknown> = {},
): Promise<void> => {
  try {
    await collection.createIndex(keys, options);
  } catch (error: any) {
    if (error?.code === 85 || error?.code === 86) throw error;
    if (error?.code === 68) return; // IndexAlreadyExists
    throw error;
  }
};

export const ensureIndexes = async (
  db: Db,
  retention: Required<MongoRetentionOptions>,
): Promise<void> => {
  const schedules = db.collection<Doc>(COLLECTIONS.schedules);
  const executions = db.collection<Doc>(COLLECTIONS.executions);
  const logs = db.collection<Doc>(COLLECTIONS.logs);
  const audits = db.collection<Doc>(COLLECTIONS.audits);

  await Promise.all([
    createIndexSafe(schedules, { job_id: 1 }, { unique: true, name: 'job_id_1' }),
    createIndexSafe(schedules, { enabled: 1 }, { name: 'enabled_1' }),
    createIndexSafe(
      schedules,
      { lock_expires_at: 1 },
      { name: 'lock_expires_at_1' },
    ),
    createIndexSafe(
      executions,
      { job_id: 1, started_at: -1 },
      { name: 'job_id_1_started_at_-1' },
    ),
    createIndexSafe(
      executions,
      { status: 1, started_at: -1 },
      { name: 'status_1_started_at_-1' },
    ),
    createIndexSafe(
      logs,
      { job_id: 1, ts: -1 },
      { name: 'job_id_1_ts_-1' },
    ),
    createIndexSafe(
      logs,
      { execution_id: 1, seq: 1 },
      { name: 'execution_id_1_seq_1' },
    ),
    createIndexSafe(
      logs,
      { execution_id: 1, ts: -1 },
      { name: 'execution_id_1_ts_-1' },
    ),
    createIndexSafe(
      audits,
      { job_id: 1, ts: -1 },
      { name: 'job_id_1_ts_-1' },
    ),
    createIndexSafe(audits, { ts: -1 }, { name: 'ts_-1' }),
    createIndexSafe(
      audits,
      { command: 1, ts: -1 },
      { name: 'command_1_ts_-1' },
    ),
    createIndexSafe(
      audits,
      { outcome: 1, ts: -1 },
      { name: 'outcome_1_ts_-1' },
    ),
    createIndexSafe(
      audits,
      { bulk_id: 1, ts: -1 },
      { name: 'bulk_id_1_ts_-1' },
    ),
  ]);

  if (retention.executionRetentionDays > 0) {
    await createIndexSafe(
      executions,
      { started_at: 1 },
      {
        name: 'cron_execution_ttl',
        expireAfterSeconds: retention.executionRetentionDays * 86400,
      },
    );
  }
  if (retention.logRetentionDays > 0) {
    await createIndexSafe(
      logs,
      { ts: 1 },
      {
        name: 'cron_job_log_ttl',
        expireAfterSeconds: retention.logRetentionDays * 86400,
      },
    );
  }
  if (retention.auditRetentionDays > 0) {
    await createIndexSafe(
      audits,
      { ts: 1 },
      {
        name: 'tbl_cron_management_audits_ttl',
        expireAfterSeconds: retention.auditRetentionDays * 86400,
      },
    );
  }
};

