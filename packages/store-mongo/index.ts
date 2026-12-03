import {
  MongoClient,
  ObjectId,
  type Collection,
  type Db,
  type Document,
  type IndexSpecification,
} from 'mongodb';
import {
  DEFAULT_LOG_LINE_CAP,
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
import { CronzivoError, sanitizeText } from '@cronzivo/core';

const COLLECTIONS = {
  schedules: 'tbl_cron_schedules',
  executions: 'tbl_cron_executions',
  logs: 'tbl_cron_job_logs',
  audits: 'tbl_cron_management_audits',
} as const;

export interface MongoRetentionOptions {
  executionRetentionDays?: number;
  logRetentionDays?: number;
  auditRetentionDays?: number;
}

export interface MongoCronStoreOptions extends MongoRetentionOptions {
  uri: string;
  dbName?: string;
  client?: MongoClient;
  /** Refuse to run against a database whose name does not contain "test". */
  requireTestDatabase?: boolean;
}

const assertCursorId = (id: string): ObjectId => {
  if (!ObjectId.isValid(id)) {
    throw new CronzivoError(400, 'VALIDATION_ERROR', 'Invalid cursor');
  }
  return new ObjectId(id);
};

const cursorOf = (cursor: string): [Date, ObjectId] => {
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

const pageOf = <T>(
  rows: T[],
  limit: number,
  cursorOfRow: (row: T) => [number, string],
): Page<T> => {
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page,
    next_cursor:
      hasMore && last ? encodeCursor(cursorOfRow(last)) : null,
  };
};

type Doc = Document & { _id: ObjectId };

const idOf = (doc: { _id: ObjectId | string }): string =>
  String(doc._id);

const scheduleDoc = (doc: Doc): ScheduleDoc => ({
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

const executionDoc = (doc: Doc): ExecutionDoc => ({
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
  created_at: doc.created_at ?? new Date(0),
  updated_at: doc.updated_at ?? new Date(0),
});

const logDoc = (doc: Doc): LogDoc => ({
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

const auditDoc = (doc: Doc): AuditDoc => ({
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

const databaseNameFromUri = (uri: string): string => {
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

export class MongoCronStore implements CronStore {
  private readonly uri: string;
  private readonly databaseName: string;
  private readonly retention: Required<MongoRetentionOptions>;
  private readonly injectedClient?: MongoClient;
  private client: MongoClient | null = null;
  private db: Db | null = null;

  constructor(options: MongoCronStoreOptions) {
    this.uri = options.uri;
    this.databaseName =
      options.dbName || databaseNameFromUri(options.uri);
    if (!this.databaseName) {
      throw new Error(
        '[cronzivo] MongoDB URI must include a database name or dbName option',
      );
    }
    if (options.requireTestDatabase) {
      assertTestMongoUri(`mongodb://localhost/${this.databaseName}`);
    }
    this.injectedClient = options.client;
    this.retention = {
      executionRetentionDays: options.executionRetentionDays ?? 30,
      logRetentionDays: options.logRetentionDays ?? 30,
      auditRetentionDays: options.auditRetentionDays ?? 90,
    };
  }

  private collections(): {
    schedules: Collection<Doc>;
    executions: Collection<Doc>;
    logs: Collection<Doc>;
    audits: Collection<Doc>;
  } {
    if (!this.db) throw new Error('[cronzivo] Mongo store is not initialised');
    return {
      schedules: this.db.collection<Doc>(COLLECTIONS.schedules),
      executions: this.db.collection<Doc>(COLLECTIONS.executions),
      logs: this.db.collection<Doc>(COLLECTIONS.logs),
      audits: this.db.collection<Doc>(COLLECTIONS.audits),
    };
  }

  async init(): Promise<void> {
    if (this.db) return;
    this.client = this.injectedClient ?? new MongoClient(this.uri);
    if (!this.injectedClient) await this.client.connect();
    this.db = this.client.db(this.databaseName);
    try {
      await this.ensureIndexes();
    } catch (error: any) {
      if (error?.code === 85 || error?.code === 86) {
        throw new Error(
          `[cronzivo] MongoDB index conflict in ${this.databaseName}: ${error.message}. Drop or align the conflicting CronZivo index before retrying.`,
        );
      }
      throw error;
    }
  }

  private async createIndex(
    collection: Collection<Doc>,
    keys: IndexSpecification,
    options: Record<string, unknown> = {},
  ): Promise<void> {
    try {
      await collection.createIndex(keys, options);
    } catch (error: any) {
      if (error?.code === 85 || error?.code === 86) throw error;
      if (error?.code === 68) return; // IndexAlreadyExists
      throw error;
    }
  }

  private async ensureIndexes(): Promise<void> {
    const { schedules, executions, logs, audits } = this.collections();
    await Promise.all([
      this.createIndex(schedules, { job_id: 1 }, { unique: true, name: 'job_id_1' }),
      this.createIndex(schedules, { enabled: 1 }, { name: 'enabled_1' }),
      this.createIndex(
        schedules,
        { lock_expires_at: 1 },
        { name: 'lock_expires_at_1' },
      ),
      this.createIndex(
        executions,
        { job_id: 1, started_at: -1 },
        { name: 'job_id_1_started_at_-1' },
      ),
      this.createIndex(
        executions,
        { status: 1, started_at: -1 },
        { name: 'status_1_started_at_-1' },
      ),
      this.createIndex(
        logs,
        { job_id: 1, ts: -1 },
        { name: 'job_id_1_ts_-1' },
      ),
      this.createIndex(
        logs,
        { execution_id: 1, seq: 1 },
        { name: 'execution_id_1_seq_1' },
      ),
      this.createIndex(
        logs,
        { execution_id: 1, ts: -1 },
        { name: 'execution_id_1_ts_-1' },
      ),
      this.createIndex(
        audits,
        { job_id: 1, ts: -1 },
        { name: 'job_id_1_ts_-1' },
      ),
      this.createIndex(audits, { ts: -1 }, { name: 'ts_-1' }),
      this.createIndex(
        audits,
        { command: 1, ts: -1 },
        { name: 'command_1_ts_-1' },
      ),
      this.createIndex(
        audits,
        { outcome: 1, ts: -1 },
        { name: 'outcome_1_ts_-1' },
      ),
      this.createIndex(
        audits,
        { bulk_id: 1, ts: -1 },
        { name: 'bulk_id_1_ts_-1' },
      ),
    ]);

    if (this.retention.executionRetentionDays > 0) {
      await this.createIndex(
        executions,
        { started_at: 1 },
        {
          name: 'cron_execution_ttl',
          expireAfterSeconds: this.retention.executionRetentionDays * 86400,
        },
      );
    }
    if (this.retention.logRetentionDays > 0) {
      await this.createIndex(
        logs,
        { ts: 1 },
        {
          name: 'cron_job_log_ttl',
          expireAfterSeconds: this.retention.logRetentionDays * 86400,
        },
      );
    }
    if (this.retention.auditRetentionDays > 0) {
      await this.createIndex(
        audits,
        { ts: 1 },
        {
          name: 'tbl_cron_management_audits_ttl',
          expireAfterSeconds: this.retention.auditRetentionDays * 86400,
        },
      );
    }
  }

  async close(): Promise<void> {
    if (!this.client) return;
    if (!this.injectedClient) await this.client.close();
    this.client = null;
    this.db = null;
  }

  async ping(): Promise<boolean> {
    if (!this.db) await this.init();
    await this.db?.command({ ping: 1 });
    return true;
  }

  async seedSchedules(jobs: readonly CronJobDefinition[]): Promise<void> {
    const { schedules } = this.collections();
    const now = new Date();
    for (const job of jobs) {
      try {
        await schedules.updateOne(
          { job_id: job.id },
          {
            $setOnInsert: {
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
            },
          },
          { upsert: true },
        );
      } catch (error: any) {
        if (error?.code !== 11000) throw error;
      }
    }
  }

  async getSchedule(jobId: string): Promise<ScheduleDoc | null> {
    const { schedules } = this.collections();
    const row = await schedules.findOne({ job_id: jobId });
    return row ? scheduleDoc(row as Doc) : null;
  }

  async listSchedules(jobIds: readonly string[]): Promise<ScheduleDoc[]> {
    if (jobIds.length === 0) return [];
    const { schedules } = this.collections();
    const rows = await schedules.find({ job_id: { $in: [...jobIds] } }).toArray();
    return rows.map((row) => scheduleDoc(row as Doc));
  }

  async setScheduleEnabled(
    jobId: string,
    enabled: boolean,
  ): Promise<ScheduleDoc | null> {
    const { schedules } = this.collections();
    const row = await schedules.findOneAndUpdate(
      { job_id: jobId },
      { $set: { enabled, updated_at: new Date() } },
      { returnDocument: 'after' },
    );
    return row ? scheduleDoc(row as Doc) : null;
  }

  async updateSchedule(
    jobId: string,
    patch: Pick<
      ScheduleDoc,
      'cron_expression' | 'timezone' | 'source' | 'updated_by'
    > & { expectedVersion?: number },
  ): Promise<ScheduleDoc | null> {
    const { schedules } = this.collections();
    const query: Record<string, unknown> = { job_id: jobId };
    if (patch.expectedVersion !== undefined) {
      query.version = patch.expectedVersion;
    }
    const row = await schedules.findOneAndUpdate(
      query,
      {
        $set: {
          cron_expression: patch.cron_expression,
          timezone: patch.timezone,
          source: patch.source,
          updated_by: patch.updated_by,
          updated_at: new Date(),
        },
        $inc: { version: 1 },
      },
      { returnDocument: 'after' },
    );
    return row ? scheduleDoc(row as Doc) : null;
  }

  async acquireLease(
    jobId: string,
    executionId: string,
    now: Date,
    expiresAt: Date,
  ): Promise<boolean> {
    const { schedules } = this.collections();
    const row = await schedules.findOneAndUpdate(
      {
        job_id: jobId,
        $or: [
          { lock_execution_id: null },
          { lock_expires_at: null },
          { lock_expires_at: { $lte: now } },
        ],
      },
      {
        $set: {
          lock_execution_id: executionId,
          lock_expires_at: expiresAt,
          updated_at: new Date(),
        },
      },
      { returnDocument: 'after' },
    );
    return Boolean(row);
  }

  async releaseLease(jobId: string, executionId: string): Promise<void> {
    const { schedules } = this.collections();
    await schedules.updateOne(
      { job_id: jobId, lock_execution_id: executionId },
      {
        $set: {
          lock_execution_id: null,
          lock_expires_at: null,
          updated_at: new Date(),
        },
      },
    );
  }

  async isLeaseHeld(jobId: string, now: Date): Promise<boolean> {
    const { schedules } = this.collections();
    const row = await schedules.findOne(
      { job_id: jobId },
      { projection: { lock_execution_id: 1, lock_expires_at: 1 } },
    );
    return Boolean(
      row?.lock_execution_id &&
        row.lock_expires_at &&
        new Date(row.lock_expires_at).getTime() > now.getTime(),
    );
  }

  async createExecution(input: CreateExecutionInput): Promise<ExecutionDoc> {
    const { executions } = this.collections();
    const now = new Date();
    const skipped = input.status === 'SKIPPED';
    const document = {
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
    const result = await executions.insertOne(document as unknown as Doc);
    return executionDoc({ ...document, _id: result.insertedId } as unknown as Doc);
  }

  async finishExecution(input: FinishExecutionInput): Promise<number> {
    const { executions } = this.collections();
    const finishedAt = new Date();
    const duration = Math.max(
      0,
      finishedAt.getTime() - input.startedAt.getTime(),
    );
    await executions.updateOne(
      { execution_id: input.executionId },
      {
        $set: {
          status: input.status,
          finished_at: finishedAt,
          duration_ms: duration,
          summary: input.summary ? sanitizeText(input.summary, 500) : null,
          error_message: input.errorMessage
            ? sanitizeText(input.errorMessage, 500)
            : null,
          updated_at: finishedAt,
        },
      },
    );
    return duration;
  }

  async getLastExecutions(
    jobIds: readonly string[],
  ): Promise<Map<string, ExecutionDoc>> {
    if (jobIds.length === 0) return new Map();
    const { executions } = this.collections();
    const rows = await executions
      .aggregate([
        { $match: { job_id: { $in: [...jobIds] } } },
        { $sort: { started_at: -1, _id: -1 } },
        { $group: { _id: '$job_id', row: { $first: '$$ROOT' } } },
      ])
      .toArray();
    return new Map(
      rows.map((entry: any) => [
        String(entry._id),
        executionDoc(entry.row as Doc),
      ]),
    );
  }

  async listExecutions(
    filter: ExecutionFilter,
  ): Promise<Page<ExecutionDoc>> {
    const { executions } = this.collections();
    const query: Record<string, unknown> = { job_id: filter.jobId };
    if (filter.status) query.status = filter.status;
    if (filter.trigger) query.trigger = filter.trigger;
    if (filter.from || filter.to) {
      const range: Record<string, Date> = {};
      if (filter.from) range.$gte = filter.from;
      if (filter.to) range.$lte = filter.to;
      query.started_at = range;
    }
    if (filter.cursor) {
      const [date, id] = cursorOf(filter.cursor);
      query.$or = [
        { started_at: { $lt: date } },
        { started_at: date, _id: { $lt: id } },
      ];
    }
    const rows = await executions
      .find(query)
      .sort({ started_at: -1, _id: -1 })
      .limit(filter.limit + 1)
      .toArray();
    return pageOf(
      rows.map((row) => executionDoc(row as Doc)),
      filter.limit,
      (row) => [row.started_at.getTime(), row._id],
    );
  }

  async writeLog(input: WriteLogInput): Promise<void> {
    const { logs } = this.collections();
    let seq = 0;
    if (input.executionId) {
      const last = await logs
        .find({ execution_id: input.executionId })
        .sort({ seq: -1 })
        .limit(1)
        .next();
      seq = Number((last as any)?.seq ?? 0) + 1;
      if (seq > DEFAULT_LOG_LINE_CAP) return;
    }
    const now = new Date();
    await logs.insertOne({
      job_id: input.jobId,
      execution_id: input.executionId ?? null,
      seq,
      level: input.level,
      message: sanitizeText(input.message, 2000),
      data: input.data ?? null,
      ts: now,
      created_at: now,
      updated_at: now,
    } as unknown as Doc);
  }

  async listLogs(filter: LogFilter): Promise<Page<LogDoc>> {
    const { logs } = this.collections();
    const query: Record<string, unknown> = { job_id: filter.jobId };
    if (filter.executionId) query.execution_id = filter.executionId;
    if (filter.level) query.level = filter.level;
    if (filter.cursor) {
      const [date, id] = cursorOf(filter.cursor);
      query.$or = [
        { ts: { $lt: date } },
        { ts: date, _id: { $lt: id } },
      ];
    }
    const rows = await logs
      .find(query)
      .sort({ ts: -1, _id: -1 })
      .limit(filter.limit + 1)
      .toArray();
    return pageOf(
      rows.map((row) => logDoc(row as Doc)),
      filter.limit,
      (row) => [row.ts.getTime(), row._id],
    );
  }

  async writeAudit(input: WriteAuditInput): Promise<void> {
    const { audits } = this.collections();
    const now = new Date();
    await audits.insertOne({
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
    } as unknown as Doc);
  }

  async listAudit(filter: AuditFilter): Promise<Page<AuditDoc>> {
    const { audits } = this.collections();
    const query: Record<string, unknown> = {};
    if (filter.jobId) query.job_id = filter.jobId;
    if (filter.command) query.command = filter.command;
    if (filter.outcome) query.outcome = filter.outcome;
    if (filter.from || filter.to) {
      const range: Record<string, Date> = {};
      if (filter.from) range.$gte = filter.from;
      if (filter.to) range.$lte = filter.to;
      query.ts = range;
    }
    if (filter.cursor) {
      const [date, id] = cursorOf(filter.cursor);
      query.$or = [
        { ts: { $lt: date } },
        { ts: date, _id: { $lt: id } },
      ];
    }
    const rows = await audits
      .find(query)
      .sort({ ts: -1, _id: -1 })
      .limit(filter.limit + 1)
      .toArray();
    return pageOf(
      rows.map((row) => auditDoc(row as Doc)),
      filter.limit,
      (row) => [row.ts.getTime(), row._id],
    );
  }
}

export { COLLECTIONS as CRONZIVO_COLLECTIONS };
