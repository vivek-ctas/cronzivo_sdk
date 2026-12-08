import { MongoClient, type Collection, type Db } from 'mongodb';
import {
  DEFAULT_LOG_LINE_CAP,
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
import { sanitizeText } from '@cronzivo/core';
import { ensureIndexes, type MongoRetentionOptions } from './indexes';
import {
  COLLECTIONS,
  assertTestMongoUri,
  auditDoc,
  cursorOf,
  databaseNameFromUri,
  executionDoc,
  logDoc,
  pageOf,
  scheduleDoc,
  type Doc,
} from './mappers';

export interface MongoCronStoreOptions extends MongoRetentionOptions {
  uri?: string;
  dbName?: string;
  client?: MongoClient;
  db?: Db;
  requireTestDatabase?: boolean;
}

export class MongoCronStore implements CronStore {
  private readonly uri: string;
  private readonly databaseName: string;
  private readonly retention: Required<MongoRetentionOptions>;
  private readonly injectedClient?: MongoClient;
  private readonly injectedDb?: Db;
  private client: MongoClient | null = null;
  private db: Db | null = null;

  constructor(options: MongoCronStoreOptions) {
    if (!options.db && !options.uri) {
      throw new Error(
        '[cronzivo] MongoCronStore requires either uri or db option',
      );
    }
    this.uri = options.uri ?? '';
    this.injectedClient = options.client;
    this.injectedDb = options.db;
    this.databaseName =
      options.dbName ||
      options.db?.databaseName ||
      databaseNameFromUri(this.uri);

    if (!this.databaseName) {
      throw new Error(
        '[cronzivo] MongoDB URI must include a database name or dbName/db option',
      );
    }
    if (options.requireTestDatabase) {
      assertTestMongoUri(`mongodb://localhost/${this.databaseName}`);
    }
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
    if (this.injectedDb) {
      this.db = this.injectedDb;
    } else {
      this.client = this.injectedClient ?? new MongoClient(this.uri);
      if (!this.injectedClient) await this.client.connect();
      this.db = this.client.db(this.databaseName);
    }
    try {
      await ensureIndexes(this.db, this.retention);
    } catch (error: any) {
      if (error?.code === 85 || error?.code === 86) {
        throw new Error(
          `[cronzivo] MongoDB index conflict in ${this.databaseName}: ${error.message}. Drop or align the conflicting CronZivo index before retrying.`,
        );
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.client && !this.injectedClient && !this.injectedDb) {
      await this.client.close();
    }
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
    const setFields: Record<string, unknown> = {
      status: input.status,
      finished_at: finishedAt,
      duration_ms: duration,
      summary: input.summary ? sanitizeText(input.summary, 500) : null,
      error_message: input.errorMessage
        ? sanitizeText(input.errorMessage, 500)
        : null,
      updated_at: finishedAt,
    };
    if (input.logLines !== undefined) setFields.log_lines = input.logLines;
    if (input.warnCount !== undefined) setFields.warn_count = input.warnCount;
    if (input.errorCount !== undefined) setFields.error_count = input.errorCount;
    await executions.updateOne(
      { execution_id: input.executionId },
      { $set: setFields },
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
    let seq = input.seq ?? 0;
    if (input.executionId && input.seq === undefined) {
      const last = await logs
        .find({ execution_id: input.executionId })
        .sort({ seq: -1 })
        .limit(1)
        .next();
      seq = Number((last as any)?.seq ?? 0) + 1;
    }
    if (input.executionId && seq > DEFAULT_LOG_LINE_CAP) return;
    const now = input.ts ?? new Date();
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

  async writeLogs(inputs: readonly WriteLogInput[]): Promise<void> {
    if (inputs.length === 0) return;
    const { logs } = this.collections();
    const seqByExec = new Map<string, number>();
    const docs: Doc[] = [];

    for (const input of inputs) {
      let seq = input.seq ?? 0;
      if (input.executionId && input.seq === undefined) {
        if (!seqByExec.has(input.executionId)) {
          const last = await logs
            .find({ execution_id: input.executionId })
            .sort({ seq: -1 })
            .limit(1)
            .next();
          seqByExec.set(input.executionId, Number((last as any)?.seq ?? 0));
        }
        seq = (seqByExec.get(input.executionId) ?? 0) + 1;
        seqByExec.set(input.executionId, seq);
      }
      if (input.executionId && seq > DEFAULT_LOG_LINE_CAP) continue;
      const now = input.ts ?? new Date();
      docs.push({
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

    if (docs.length > 0) {
      await logs.insertMany(docs, { ordered: true });
    }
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

