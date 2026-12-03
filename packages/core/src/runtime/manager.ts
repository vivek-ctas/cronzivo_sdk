import crypto from 'node:crypto';
import {
  CRONZIVO_API_VERSION,
  CRONZIVO_INTEGRATION_VERSION,
  DEFAULT_LOG_LINE_CAP,
  JOB_ID_PATTERN,
  type AuditFilter,
  type AuditView,
  type BulkItemResult,
  type BulkResult,
  type CronJobDefinition,
  type CronStore,
  type CronzivoConfig,
  type ExecutionDoc,
  type ExecutionFilter,
  type ExecutionSummaryView,
  type ExecutionTrigger,
  type ExecutionView,
  type JobView,
  type LogFilter,
  type LogView,
  type ManagementAuditContext,
  type RunAccepted,
  type ScheduleDoc,
  type SchedulePreview,
  type StartResult,
  type StopResult,
} from '@cronzivo/contract';
import {
  assertValidSchedule,
  CronValidationError,
  nextRunDate,
  nextRunDates,
} from '../cron/cron';
import {
  CronzivoError,
  capabilityNotSupported,
  jobNotFound,
  mapCronValidation,
  validationError,
} from '../errors';
import { CronSchedulerAdapter } from './scheduler';
import { sanitizeText, summaryOf, toIso } from '../util';

export interface CronzivoLogger {
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

export interface CronManagerOptions {
  config: CronzivoConfig;
  store: CronStore;
  jobs?: readonly CronJobDefinition[];
  logger?: CronzivoLogger;
}

interface RunningExecution {
  executionId: string;
  controller: AbortController;
  bulk: boolean;
}

interface QueuedRun {
  job: CronJobDefinition;
  executionId: string;
  audit: ManagementAuditContext;
}

const SKIPPED_CODES = new Set(['JOB_ALREADY_RUNNING', 'JOB_NOT_RUNNABLE']);

const cloneDefaults = (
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

const executionSummary = (row: ExecutionDoc): ExecutionSummaryView => ({
  execution_id: row.execution_id,
  status: row.status,
  trigger: row.trigger,
  started_at: toIso(row.started_at) as string,
  finished_at: toIso(row.finished_at),
  duration_ms: row.duration_ms,
});

const executionView = (row: ExecutionDoc): ExecutionView => ({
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
});

const logView = (row: {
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

const auditView = (row: {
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

export class CronManager {
  readonly config: CronzivoConfig;
  readonly store: CronStore;
  private readonly jobs = new Map<string, CronJobDefinition>();
  private readonly scheduler: CronSchedulerAdapter;
  private readonly running = new Map<string, RunningExecution>();
  private readonly queued = new Map<string, QueuedRun>();
  private readonly bulkQueue: QueuedRun[] = [];
  private readonly bulkRunning = new Set<string>();
  private readonly logger: Required<CronzivoLogger>;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private started = false;
  private disabled = false;
  private fallback = false;
  private stopping = false;

  private initPromise: Promise<void> | null = null;

  protected async ensureReady(): Promise<void> {
    this.initPromise ??= this.store.init();
    await this.initPromise;
  }

  constructor(options: CronManagerOptions) {
    this.config = options.config;
    this.store = options.store;
    this.logger = {
      info: options.logger?.info ?? (() => undefined),
      warn: options.logger?.warn ?? (() => undefined),
      error: options.logger?.error ?? (() => undefined),
    };
    this.scheduler = new CronSchedulerAdapter((message) =>
      this.logger.error(message),
    );
    for (const job of options.jobs ?? []) this.addJob(job);
  }

  addJob(job: CronJobDefinition): this {
    if (!JOB_ID_PATTERN.test(job.id)) {
      throw new Error(`Invalid CronZivo job id: ${job.id}`);
    }
    if (this.jobs.has(job.id)) {
      throw new Error(`Duplicate CronZivo job id: ${job.id}`);
    }
    this.jobs.set(job.id, job);
    return this;
  }

  jobList(): CronJobDefinition[] {
    return [...this.jobs.values()];
  }

  getJobDefinition(jobId: string): CronJobDefinition | undefined {
    return this.jobs.get(jobId);
  }

  private findJob(jobId: string): CronJobDefinition | undefined {
    return this.jobs.get(jobId);
  }

  isStarted(): boolean {
    return this.started;
  }

  isDisabled(): boolean {
    return this.disabled;
  }

  async start(): Promise<void> {
    if (this.started || this.disabled) return;
    if (!this.config.enabled) {
      this.disabled = true;
      return;
    }

    try {
      await this.store.init();
      await this.seedSchedules();
      this.started = true;
      await this.reconcile();
    } catch (error) {
      this.fallback = true;
      this.started = true;
      this.logger.error(
        `[CRONZIVO] init failed, using code-default fallback: ${sanitizeText(error, 300)}`,
      );
      this.armFallback();
    }

    this.reconcileTimer = setInterval(() => {
      void this.reconcile().catch((error) => {
        this.logger.error(
          `[CRONZIVO] reconcile failed: ${sanitizeText(error, 300)}`,
        );
      });
    }, this.config.reconcileSec * 1000);
    this.reconcileTimer.unref();
    this.logger.info(
      `[CRONZIVO] scheduler started (${this.jobs.size} jobs, reconcile ${this.config.reconcileSec}s)`,
    );
  }

  private armFallback(): void {
    for (const job of this.jobs.values()) {
      this.scheduler.register(
        job.id,
        job.defaultExpression,
        job.defaultTimezone,
        () => this.runScheduled(job.id),
      );
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
    this.scheduler.stopAll();
    this.started = false;
    this.disabled = false;
    this.fallback = false;

    const queued = this.bulkQueue.splice(0);
    for (const item of queued) {
      this.queued.delete(item.job.id);
      try {
        await this.store.createExecution({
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
    this.bulkRunning.clear();
    await this.store.close().catch(() => undefined);
    this.initPromise = null;
    this.stopping = false;
    this.logger.info('[CRONZIVO] scheduler stopped');
  }

  async seedSchedules(): Promise<void> {
    await this.ensureReady();
    await this.store.seedSchedules([...this.jobs.values()]);
  }

  private async ensureSchedule(job: CronJobDefinition): Promise<ScheduleDoc> {
    await this.ensureReady();
    let row = await this.store.getSchedule(job.id);
    if (!row) {
      await this.store.seedSchedules([job]);
      row = await this.store.getSchedule(job.id);
    }
    if (!row) {
      throw new CronzivoError(
        500,
        'INTERNAL_ERROR',
        'Failed to initialise job schedule',
      );
    }
    return row;
  }

  async reconcile(): Promise<void> {
    if (!this.started || this.fallback || this.stopping) return;
    const jobs = [...this.jobs.values()];
    const rows = await this.store.listSchedules(jobs.map((job) => job.id));
    const byId = new Map(rows.map((row) => [row.job_id, row]));

    for (const job of jobs) {
      const row = byId.get(job.id);
      const registered = this.scheduler.getRegistration(job.id);
      if (!row || !row.enabled) {
        if (registered) this.scheduler.unregister(job.id);
        continue;
      }
      const same =
        registered &&
        registered.expression === row.cron_expression &&
        registered.timezone === row.timezone;
      if (!same) {
        this.scheduler.register(
          job.id,
          row.cron_expression,
          row.timezone,
          () => this.runScheduled(job.id),
        );
      }
    }

    for (const id of this.scheduler.registeredIds()) {
      const row = byId.get(id);
      if (!row || !row.enabled) this.scheduler.unregister(id);
    }
  }

  private isRunning(jobId: string): boolean {
    return this.running.has(jobId);
  }

  private isQueued(jobId: string): boolean {
    return this.queued.has(jobId);
  }

  private newExecutionId(): string {
    return crypto.randomUUID();
  }

  private async leaseHeld(jobId: string): Promise<boolean> {
    await this.ensureReady();
    return this.store.isLeaseHeld(jobId, new Date());
  }

  private async acquireLease(
    jobId: string,
    executionId: string,
  ): Promise<boolean> {
    const now = new Date();
    return this.store.acquireLease(
      jobId,
      executionId,
      now,
      new Date(now.getTime() + this.config.executionLeaseMs),
    );
  }

  private async releaseLease(
    jobId: string,
    executionId: string,
  ): Promise<void> {
    try {
      await this.store.releaseLease(jobId, executionId);
    } catch (error) {
      this.logger.error(
        `[CRONZIVO] failed to release lease for ${jobId}: ${sanitizeText(error, 200)}`,
      );
    }
  }

  private async safeLog(
    jobId: string,
    executionId: string | null,
    level: 'INFO' | 'WARN' | 'ERROR',
    message: string,
    data?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.store.writeLog({
        jobId,
        executionId,
        level,
        message,
        data: data ?? null,
      });
    } catch (error) {
      this.logger.error(
        `[CRONZIVO] failed to write log for ${jobId}: ${sanitizeText(error, 200)}`,
      );
    }
  }

  private async safeAudit(input: {
    jobId: string;
    command: string;
    outcome: 'SUCCESS' | 'FAILED' | 'REJECTED';
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
    errorCode?: string | null;
    bulkId?: string | null;
    context: ManagementAuditContext;
  }): Promise<void> {
    try {
      await this.store.writeAudit(input);
    } catch (error) {
      this.logger.error(
        `[CRONZIVO] failed to write audit for ${input.jobId}: ${sanitizeText(error, 200)}`,
      );
    }
  }

  private async writeSkipped(
    jobId: string,
    executionId: string,
    trigger: ExecutionTrigger,
    triggeredBy: 'system' | 'cronzivo-panel',
    summary: string,
  ): Promise<void> {
    try {
      await this.store.createExecution({
        jobId,
        executionId,
        trigger,
        triggeredBy,
        status: 'SKIPPED',
        summary,
      });
    } catch (error) {
      this.logger.error(
        `[CRONZIVO] failed to write skipped execution for ${jobId}: ${sanitizeText(error, 200)}`,
      );
    }
  }

  private async executeAndFinish(
    job: CronJobDefinition,
    executionId: string,
    trigger: ExecutionTrigger,
    bulk: boolean,
  ): Promise<void> {
    let startedAt = new Date();
    const controller = new AbortController();
    this.running.set(job.id, { executionId, controller, bulk });

    const ctx = {
      jobId: job.id,
      executionId,
      trigger,
      signal: controller.signal,
      log: (
        level: 'INFO' | 'WARN' | 'ERROR',
        message: string,
        data?: Record<string, unknown>,
      ) => this.safeLog(job.id, executionId, level, message, data),
    };

    const timeoutMs = job.timeoutMs ?? this.config.defaultTimeoutMs;
    let timeoutHandle: NodeJS.Timeout | undefined;

    try {
      const existing = await this.store.listExecutions({
        jobId: job.id,
        limit: 1,
        cursor: undefined,
      });
      const current = existing.items.find(
        (row) => row.execution_id === executionId,
      );
      if (current) startedAt = current.started_at;

      await this.safeLog(job.id, executionId, 'INFO', 'job started');
      const handlerPromise = Promise.resolve().then(() => job.handler(ctx));
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          controller.abort();
          reject(new Error(`Job timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timeoutHandle.unref();
      });
      const result = await Promise.race([handlerPromise, timeoutPromise]);
      const summary = summaryOf(job.id, result);
      const duration = await this.store.finishExecution({
        executionId,
        status: 'SUCCESS',
        startedAt,
        summary,
      });
      await this.safeLog(job.id, executionId, 'INFO', 'job completed', {
        duration_ms: duration,
      });
      this.logger.info(`[CRONZIVO] ${job.id} completed in ${duration}ms`);
    } catch (error) {
      const message = sanitizeText(error, 500);
      let duration = 0;
      try {
        duration = await this.store.finishExecution({
          executionId,
          status: 'FAILED',
          startedAt,
          errorMessage: message,
        });
      } catch (finishError) {
        this.logger.error(
          `[CRONZIVO] failed to finish execution ${executionId}: ${sanitizeText(finishError, 200)}`,
        );
      }
      await this.safeLog(job.id, executionId, 'ERROR', 'job failed', {
        duration_ms: duration,
        error: message,
      });
      this.logger.error(
        `[CRONZIVO] ${job.id} failed in ${duration}ms: ${message}`,
      );
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      const current = this.running.get(job.id);
      if (current?.executionId === executionId) this.running.delete(job.id);
      await this.releaseLease(job.id, executionId);
      if (bulk) {
        this.bulkRunning.delete(job.id);
        void this.drainBulkQueue();
      }
    }
  }

  private async runScheduled(jobId: string): Promise<void> {
    const job = this.findJob(jobId);
    if (!job || !job.capabilities.run || this.stopping) return;
    try {
      await this.ensureSchedule(job);
    } catch (error) {
      this.logger.error(
        `[CRONZIVO] scheduled run could not load schedule for ${jobId}: ${sanitizeText(error, 200)}`,
      );
      return;
    }

    const executionId = this.newExecutionId();
    const acquired = await this.acquireLease(jobId, executionId);
    if (!acquired) {
      await this.writeSkipped(
        jobId,
        executionId,
        'SCHEDULED',
        'system',
        'overlapping run skipped',
      );
      await this.safeLog(
        jobId,
        executionId,
        'WARN',
        'scheduled run skipped: another execution holds the lease',
      );
      return;
    }

    try {
      await this.store.createExecution({
        jobId,
        executionId,
        trigger: 'SCHEDULED',
        triggeredBy: 'system',
      });
    } catch (error) {
      await this.releaseLease(jobId, executionId);
      throw error;
    }

    await this.executeAndFinish(job, executionId, 'SCHEDULED', false);
  }

  async tick(now: Date = new Date()): Promise<number> {
    if (this.disabled) return 0;
    if (!this.started) {
      try {
        await this.store.init();
        await this.seedSchedules();
        this.started = true;
      } catch {
        this.fallback = true;
        this.started = true;
      }
    }
    const jobs = [...this.jobs.values()];
    let launched = 0;
    for (const job of jobs) {
      if (!job.capabilities.run || this.isRunning(job.id) || this.isQueued(job.id)) {
        continue;
      }
      let row: ScheduleDoc | null = null;
      try {
        row = await this.store.getSchedule(job.id);
      } catch {
        row = cloneDefaults(job);
      }
      row = row ?? cloneDefaults(job);
      if (!row.enabled) continue;
      const last = await this.store
        .getLastExecutions([job.id])
        .then((map) => map.get(job.id))
        .catch(() => undefined);
      const base = last?.started_at ?? row.created_at;
      const due = nextRunDate(row.cron_expression, row.timezone, base);
      if (due && due.getTime() <= now.getTime()) {
        await this.runScheduled(job.id);
        launched += 1;
      }
    }
    return launched;
  }

  async startJob(
    jobId: string,
    audit: ManagementAuditContext,
    command = 'START',
  ): Promise<StartResult> {
    const job = this.findJob(jobId);
    if (!job) {
      await this.safeAudit({
        jobId,
        command,
        outcome: 'REJECTED',
        errorCode: 'JOB_NOT_FOUND',
        context: audit,
      });
      throw jobNotFound();
    }
    if (!job.capabilities.start) {
      await this.safeAudit({
        jobId,
        command,
        outcome: 'REJECTED',
        errorCode: 'CAPABILITY_NOT_SUPPORTED',
        context: audit,
      });
      throw capabilityNotSupported();
    }
    let row = await this.ensureSchedule(job);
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
        next_run_at: toIso(this.nextRunFor(row)),
      };
      await this.safeAudit({
        jobId,
        command,
        outcome: 'SUCCESS',
        before,
        after: before,
        context: audit,
      });
      return result;
    }

    const enabled = await this.store.setScheduleEnabled(job.id, true);
    if (!enabled) throw jobNotFound();
    row = enabled;
    try {
      await this.reconcile();
    } catch (error) {
      await this.store.setScheduleEnabled(job.id, before.enabled);
      await this.safeAudit({
        jobId,
        command,
        outcome: 'FAILED',
        errorCode: 'SCHEDULER_APPLY_FAILED',
        before,
        context: audit,
      });
      this.logger.error(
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
      next_run_at: toIso(this.nextRunFor(row)),
    };
    await this.safeAudit({
      jobId,
      command,
      outcome: 'SUCCESS',
      before,
      after: { ...before, enabled: true },
      context: audit,
    });
    return result;
  }

  async stopJob(
    jobId: string,
    audit: ManagementAuditContext,
    command = 'STOP',
  ): Promise<StopResult> {
    const job = this.findJob(jobId);
    if (!job) {
      await this.safeAudit({
        jobId,
        command,
        outcome: 'REJECTED',
        errorCode: 'JOB_NOT_FOUND',
        context: audit,
      });
      throw jobNotFound();
    }
    if (!job.capabilities.stop) {
      await this.safeAudit({
        jobId,
        command,
        outcome: 'REJECTED',
        errorCode: 'CAPABILITY_NOT_SUPPORTED',
        context: audit,
      });
      throw capabilityNotSupported();
    }
    let row = await this.ensureSchedule(job);
    const before = {
      enabled: row.enabled,
      expression: row.cron_expression,
      timezone: row.timezone,
      version: row.version,
    };
    const executionInProgress =
      this.isRunning(job.id) || (await this.leaseHeld(job.id));
    if (!row.enabled) {
      const result: StopResult = {
        id: job.id,
        scheduling: 'STOPPED',
        changed: false,
        execution_in_progress: executionInProgress,
      };
      await this.safeAudit({
        jobId,
        command,
        outcome: 'SUCCESS',
        before,
        after: before,
        context: audit,
      });
      return result;
    }

    const disabled = await this.store.setScheduleEnabled(job.id, false);
    if (!disabled) throw jobNotFound();
    row = disabled;
    try {
      await this.reconcile();
    } catch (error) {
      await this.store.setScheduleEnabled(job.id, before.enabled);
      await this.safeAudit({
        jobId,
        command,
        outcome: 'FAILED',
        errorCode: 'SCHEDULER_APPLY_FAILED',
        before,
        context: audit,
      });
      this.logger.error(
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
    await this.safeAudit({
      jobId,
      command,
      outcome: 'SUCCESS',
      before,
      after: { ...before, enabled: false },
      context: audit,
    });
    return result;
  }

  async runManual(
    jobId: string,
    audit: ManagementAuditContext,
    command = 'RUN',
  ): Promise<RunAccepted> {
    const job = this.findJob(jobId);
    if (!job) {
      await this.safeAudit({
        jobId,
        command,
        outcome: 'REJECTED',
        errorCode: 'JOB_NOT_FOUND',
        context: audit,
      });
      throw jobNotFound();
    }
    if (!job.capabilities.run) {
      await this.safeAudit({
        jobId,
        command,
        outcome: 'REJECTED',
        errorCode: 'JOB_NOT_RUNNABLE',
        context: audit,
      });
      throw new CronzivoError(
        422,
        'JOB_NOT_RUNNABLE',
        'Job cannot be run on demand',
      );
    }
    await this.ensureSchedule(job);
    if (
      this.isRunning(job.id) ||
      this.isQueued(job.id) ||
      (await this.leaseHeld(job.id))
    ) {
      await this.safeAudit({
        jobId,
        command,
        outcome: 'REJECTED',
        errorCode: 'JOB_ALREADY_RUNNING',
        after: { code: 'JOB_ALREADY_RUNNING' },
        context: audit,
      });
      throw new CronzivoError(
        409,
        'JOB_ALREADY_RUNNING',
        'Job is already running',
      );
    }

    const executionId = this.newExecutionId();
    const acquired = await this.acquireLease(job.id, executionId);
    if (!acquired) {
      await this.safeAudit({
        jobId,
        command,
        outcome: 'REJECTED',
        errorCode: 'JOB_ALREADY_RUNNING',
        after: { code: 'JOB_ALREADY_RUNNING' },
        context: audit,
      });
      throw new CronzivoError(
        409,
        'JOB_ALREADY_RUNNING',
        'Job is already running',
      );
    }

    try {
      await this.store.createExecution({
        jobId: job.id,
        executionId,
        trigger: 'MANUAL',
        triggeredBy: 'cronzivo-panel',
      });
    } catch (error) {
      await this.releaseLease(job.id, executionId);
      throw error;
    }

    const acceptedAt = new Date().toISOString();
    await this.safeAudit({
      jobId,
      command,
      outcome: 'SUCCESS',
      after: { execution_id: executionId, trigger: 'MANUAL' },
      context: audit,
    });
    void this.executeAndFinish(job, executionId, 'MANUAL', false).catch(
      (error) => {
        this.logger.error(
          `[CRONZIVO] manual run wrapper failed for ${job.id}: ${sanitizeText(error, 200)}`,
        );
      },
    );
    return {
      job_id: job.id,
      execution_id: executionId,
      status: 'RUNNING',
      accepted_at: acceptedAt,
    };
  }

  scheduleDryRun(expression: string, timezone: string): SchedulePreview {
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
  }

  async updateSchedule(
    jobId: string,
    input: {
      expression: string;
      timezone: string;
      expectedVersion?: number;
      dryRun: boolean;
    },
    audit: ManagementAuditContext,
  ): Promise<JobView | SchedulePreview> {
    const job = this.findJob(jobId);
    if (!job) {
      await this.safeAudit({
        jobId,
        command: 'SCHEDULE_UPDATE',
        outcome: 'REJECTED',
        errorCode: 'JOB_NOT_FOUND',
        context: audit,
      });
      throw jobNotFound();
    }
    if (!job.capabilities.update_schedule) {
      await this.safeAudit({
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
      await this.safeAudit({
        jobId,
        command: 'SCHEDULE_UPDATE',
        outcome: 'REJECTED',
        errorCode: mapped.code,
        context: audit,
      });
      throw mapped;
    }

    if (input.dryRun) {
      return this.scheduleDryRun(validated.expression, validated.timezone);
    }

    const row = await this.ensureSchedule(job);
    const before = {
      expression: row.cron_expression,
      timezone: row.timezone,
      version: row.version,
    };
    if (
      input.expectedVersion !== undefined &&
      input.expectedVersion !== row.version
    ) {
      await this.safeAudit({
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

    const updated = await this.store.updateSchedule(job.id, {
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
      await this.safeAudit({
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
      await this.reconcile();
    } catch (error) {
      await this.store.updateSchedule(job.id, {
        cron_expression: before.expression,
        timezone: before.timezone,
        source: row.source,
        updated_by: row.updated_by,
      });
      await this.safeAudit({
        jobId,
        command: 'SCHEDULE_UPDATE',
        outcome: 'FAILED',
        errorCode: 'SCHEDULER_APPLY_FAILED',
        before,
        context: audit,
      });
      this.logger.error(
        `[CRONZIVO] schedule apply failed for ${job.id}: ${sanitizeText(error, 200)}`,
      );
      throw new CronzivoError(
        500,
        'SCHEDULER_APPLY_FAILED',
        'Schedule was persisted but the scheduler apply failed',
      );
    }

    await this.safeAudit({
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
    return this.getJob(job.id);
  }

  async resetSchedule(
    jobId: string,
    audit: ManagementAuditContext,
  ): Promise<JobView> {
    const job = this.findJob(jobId);
    if (!job) {
      await this.safeAudit({
        jobId,
        command: 'SCHEDULE_UPDATE',
        outcome: 'REJECTED',
        errorCode: 'JOB_NOT_FOUND',
        context: audit,
      });
      throw jobNotFound();
    }
    if (!job.capabilities.update_schedule) {
      await this.safeAudit({
        jobId,
        command: 'SCHEDULE_UPDATE',
        outcome: 'REJECTED',
        errorCode: 'CAPABILITY_NOT_SUPPORTED',
        context: audit,
      });
      throw capabilityNotSupported();
    }
    const row = await this.ensureSchedule(job);
    const before = {
      expression: row.cron_expression,
      timezone: row.timezone,
      version: row.version,
    };
    const updated = await this.store.updateSchedule(job.id, {
      cron_expression: job.defaultExpression,
      timezone: job.defaultTimezone,
      source: 'default',
      updated_by: 'cronzivo-panel',
    });
    if (!updated) throw jobNotFound();
    try {
      await this.reconcile();
    } catch {
      await this.store.updateSchedule(job.id, {
        cron_expression: before.expression,
        timezone: before.timezone,
        source: row.source,
        updated_by: row.updated_by,
      });
      await this.safeAudit({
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
    await this.safeAudit({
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
    return this.getJob(job.id);
  }

  private resolveBulkIds(jobIds: unknown): string[] {
    if (jobIds === undefined || jobIds === null) {
      return [...this.jobs.keys()];
    }
    if (!Array.isArray(jobIds)) {
      throw validationError('job_ids must be an array of strings or null');
    }
    if (jobIds.length === 0) {
      throw validationError('job_ids must not be empty');
    }
    const ids: string[] = [];
    for (const value of jobIds) {
      if (typeof value !== 'string') {
        throw validationError('job_ids must contain only strings');
      }
      if (!ids.includes(value)) ids.push(value);
    }
    return ids;
  }

  private summarize(results: BulkItemResult[], queued: number): BulkResult {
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
      summary: {
        total: results.length,
        succeeded,
        failed,
        skipped,
        queued,
      },
    };
  }

  async bulkStart(input: {
    jobIds: unknown;
    audit: ManagementAuditContext;
  }): Promise<BulkResult> {
    const ids = this.resolveBulkIds(input.jobIds);
    const audit = { ...input.audit, bulkId: this.newExecutionId() };
    const results: BulkItemResult[] = [];
    for (const jobId of ids) {
      try {
        const result = await this.startJob(jobId, audit, 'BULK_START');
        results.push({
          job_id: jobId,
          ok: true,
          changed: result.changed,
        });
      } catch (error) {
        results.push(this.bulkFailure(jobId, error));
      }
    }
    return this.summarize(results, 0);
  }

  async bulkStop(input: {
    jobIds: unknown;
    audit: ManagementAuditContext;
  }): Promise<BulkResult> {
    const ids = this.resolveBulkIds(input.jobIds);
    const audit = { ...input.audit, bulkId: this.newExecutionId() };
    const results: BulkItemResult[] = [];
    for (const jobId of ids) {
      try {
        const result = await this.stopJob(jobId, audit, 'BULK_STOP');
        results.push({
          job_id: jobId,
          ok: true,
          changed: result.changed,
        });
      } catch (error) {
        results.push(this.bulkFailure(jobId, error));
      }
    }
    return this.summarize(results, 0);
  }

  async bulkRun(input: {
    jobIds: unknown;
    audit: ManagementAuditContext;
  }): Promise<BulkResult> {
    const ids = this.resolveBulkIds(input.jobIds);
    const audit = { ...input.audit, bulkId: this.newExecutionId() };
    const results: BulkItemResult[] = [];
    let queued = 0;

    for (const jobId of ids) {
      const job = this.findJob(jobId);
      if (!job) {
        await this.safeAudit({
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
        await this.safeAudit({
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
        this.isRunning(jobId) ||
        this.isQueued(jobId) ||
        (await this.leaseHeld(jobId))
      ) {
        await this.safeAudit({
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

      await this.ensureSchedule(job);
      const executionId = this.newExecutionId();
      const canStart =
        this.bulkRunning.size < this.config.bulkRunConcurrency;
      if (!canStart) {
        const item: QueuedRun = { job, executionId, audit };
        this.queued.set(jobId, item);
        this.bulkQueue.push(item);
        queued += 1;
        await this.safeAudit({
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

      const acquired = await this.acquireLease(jobId, executionId);
      if (!acquired) {
        await this.safeAudit({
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
        await this.store.createExecution({
          jobId,
          executionId,
          trigger: 'MANUAL',
          triggeredBy: 'cronzivo-panel',
        });
      } catch (error) {
        await this.releaseLease(jobId, executionId);
        results.push(this.bulkFailure(jobId, error));
        continue;
      }

      this.bulkRunning.add(jobId);
      await this.safeAudit({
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
      void this.executeAndFinish(
        job,
        executionId,
        'MANUAL',
        true,
      ).catch((error) => {
        this.logger.error(
          `[CRONZIVO] bulk run wrapper failed for ${job.id}: ${sanitizeText(error, 200)}`,
        );
      });
    }

    return this.summarize(results, queued);
  }

  private async drainBulkQueue(): Promise<void> {
    while (
      !this.stopping &&
      this.bulkRunning.size < this.config.bulkRunConcurrency &&
      this.bulkQueue.length > 0
    ) {
      const item = this.bulkQueue.shift();
      if (!item) break;
      this.queued.delete(item.job.id);
      if (
        !this.jobs.has(item.job.id) ||
        this.isRunning(item.job.id) ||
        (await this.leaseHeld(item.job.id))
      ) {
        await this.writeSkipped(
          item.job.id,
          item.executionId,
          'MANUAL',
          'cronzivo-panel',
          'queued run skipped: job unavailable or already running',
        );
        continue;
      }
      const acquired = await this.acquireLease(
        item.job.id,
        item.executionId,
      );
      if (!acquired) {
        await this.writeSkipped(
          item.job.id,
          item.executionId,
          'MANUAL',
          'cronzivo-panel',
          'queued run skipped: lease unavailable',
        );
        continue;
      }
      try {
        await this.store.createExecution({
          jobId: item.job.id,
          executionId: item.executionId,
          trigger: 'MANUAL',
          triggeredBy: 'cronzivo-panel',
        });
      } catch (error) {
        await this.releaseLease(item.job.id, item.executionId);
        this.logger.error(
          `[CRONZIVO] failed to start queued run for ${item.job.id}: ${sanitizeText(error, 200)}`,
        );
        continue;
      }
      this.bulkRunning.add(item.job.id);
      void this.executeAndFinish(
        item.job,
        item.executionId,
        'MANUAL',
        true,
      ).catch((error) => {
        this.logger.error(
          `[CRONZIVO] queued run wrapper failed for ${item.job.id}: ${sanitizeText(error, 200)}`,
        );
      });
    }
  }

  private bulkFailure(jobId: string, error: unknown): BulkItemResult {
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
  }

  private nextRunFor(row: ScheduleDoc): Date | null {
    if (!row.enabled) return null;
    return nextRunDate(row.cron_expression, row.timezone);
  }

  private jobView(
    job: CronJobDefinition,
    row: ScheduleDoc,
    lastExecution: ExecutionDoc | null,
  ): JobView {
    return {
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
      execution: this.isRunning(job.id) ? 'RUNNING' : 'IDLE',
      queued: this.isQueued(job.id),
      next_run_at: toIso(this.nextRunFor(row)),
      last_execution: lastExecution
        ? executionSummary(lastExecution)
        : null,
      runtime: 'nodejs',
      scheduler: 'cron-parser',
      capabilities: job.capabilities,
    };
  }

  async listJobs(): Promise<{ items: JobView[]; total: number }> {
    await this.ensureReady();
    const jobs = [...this.jobs.values()];
    const rows = await this.store
      .listSchedules(jobs.map((job) => job.id))
      .catch(() => []);
    const byId = new Map(rows.map((row) => [row.job_id, row]));
    const lastByJob = await this.store
      .getLastExecutions(jobs.map((job) => job.id))
      .catch(() => new Map<string, ExecutionDoc>());
    const items = jobs.map((job) =>
      this.jobView(
        job,
        cloneDefaults(job, byId.get(job.id)),
        lastByJob.get(job.id) ?? null,
      ),
    );
    return { items, total: items.length };
  }

  async getJob(jobId: string): Promise<JobView> {
    const job = this.findJob(jobId);
    if (!job) throw jobNotFound();
    const row = await this.ensureSchedule(job);
    const lastByJob = await this.store.getLastExecutions([job.id]);
    return this.jobView(job, row, lastByJob.get(job.id) ?? null);
  }

  async getStatus(jobId: string) {
    const view = await this.getJob(jobId);
    return {
      id: view.id,
      scheduling: view.scheduling,
      execution: view.execution,
      queued: view.queued ?? false,
      next_run_at: view.next_run_at,
      last_execution: view.last_execution,
    };
  }

  async executions(jobId: string, filter: Omit<ExecutionFilter, 'jobId'>) {
    await this.ensureReady();
    if (!this.findJob(jobId)) throw jobNotFound();
    if (
      filter.status &&
      !['RUNNING', 'SUCCESS', 'FAILED', 'SKIPPED'].includes(filter.status)
    ) {
      throw validationError('Invalid status filter');
    }
    if (
      filter.trigger &&
      !['SCHEDULED', 'MANUAL'].includes(filter.trigger)
    ) {
      throw validationError('Invalid trigger filter');
    }
    if (filter.from && filter.to && filter.from > filter.to) {
      throw validationError('from must be before to');
    }
    const page = await this.store.listExecutions({ jobId, ...filter });
    return {
      items: page.items.map(executionView),
      next_cursor: page.next_cursor,
    };
  }

  async logs(jobId: string, filter: Omit<LogFilter, 'jobId'>) {
    await this.ensureReady();
    if (!this.findJob(jobId)) throw jobNotFound();
    if (
      filter.level &&
      !['INFO', 'WARN', 'ERROR'].includes(filter.level)
    ) {
      throw validationError('Invalid level filter');
    }
    let executionId = filter.executionId;
    if (!executionId) {
      const latest = await this.store.getLastExecutions([jobId]);
      executionId = latest.get(jobId)?.execution_id;
      if (!executionId) return { items: [], next_cursor: null };
    }
    const page = await this.store.listLogs({
      jobId,
      ...filter,
      executionId,
    });
    return {
      items: page.items.map(logView),
      next_cursor: page.next_cursor,
    };
  }

  async audit(jobId: string, filter: Omit<AuditFilter, 'jobId'>) {
    await this.ensureReady();
    if (!this.findJob(jobId)) throw jobNotFound();
    const page = await this.store.listAudit({ jobId, ...filter });
    return {
      items: page.items.map(auditView),
      next_cursor: page.next_cursor,
    };
  }

  async globalAudit(filter: AuditFilter) {
    await this.ensureReady();
    if (
      filter.outcome &&
      !['SUCCESS', 'FAILED', 'REJECTED'].includes(filter.outcome)
    ) {
      throw validationError('Invalid outcome filter');
    }
    if (filter.from && filter.to && filter.from > filter.to) {
      throw validationError('from must be before to');
    }
    const page = await this.store.listAudit(filter);
    return {
      items: page.items.map(auditView),
      next_cursor: page.next_cursor,
    };
  }

  capabilities() {
    return {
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
    };
  }

  health() {
    const scheduler = this.started
      ? this.fallback
        ? 'error'
        : 'running'
      : 'stopped';
    return {
      status:
        scheduler === 'running' && !this.fallback ? 'ok' : 'degraded',
      scheduler,
      jobs_total: this.jobs.size,
      time: new Date().toISOString(),
      key_slots: {
        secondary_configured: Boolean(this.config.apiKeySecondary),
      },
      integration_version: CRONZIVO_INTEGRATION_VERSION,
      api_version: CRONZIVO_API_VERSION,
      runtime: 'nodejs',
      scheduler_library: 'cron-parser',
    };
  }

  /** Exposed for tests and diagnostics. */
  debugState() {
    return {
      started: this.started,
      disabled: this.disabled,
      fallback: this.fallback,
      running: [...this.running.keys()],
      queued: [...this.queued.keys()],
      bulkRunning: [...this.bulkRunning],
      scheduler: this.scheduler.registeredIds(),
      logLineCap: DEFAULT_LOG_LINE_CAP,
    };
  }
}

export const isCronValidationError = (
  error: unknown,
): error is CronValidationError => error instanceof CronValidationError;

export const cronErrorStatus = (error: unknown): number =>
  error instanceof CronzivoError ? error.statusCode : 500;
