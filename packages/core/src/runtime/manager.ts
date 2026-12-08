import {
  DEFAULT_LOG_LINE_CAP,
  JOB_ID_PATTERN,
  type AuditFilter,
  type BulkResult,
  type CronJobDefinition,
  type CronStore,
  type CronzivoConfig,
  type ExecutionDoc,
  type ExecutionFilter,
  type JobView,
  type LogFilter,
  type ManagementAuditContext,
  type RunAccepted,
  type ScheduleDoc,
  type SchedulePreview,
  type StartResult,
  type StopResult,
} from '@cronzivo/contract';
import {
  executeBulkRun,
  executeBulkStart,
  executeBulkStop,
} from '../commands/bulk';
import {
  executeRunManual,
  executeStartJob,
  executeStopJob,
} from '../commands/lifecycle';
import {
  buildScheduleDryRun,
  executeResetSchedule,
  executeUpdateSchedule,
} from '../commands/schedule';
import { CronValidationError, nextRunDate } from '../cron/cron';
import { CronzivoError, jobNotFound, validationError } from '../errors';
import { sanitizeText } from '../util';
import {
  auditView,
  buildCapabilities,
  buildHealth,
  buildJobView,
  cloneDefaults,
  executionView,
  logView,
} from '../views/view-mappers';
import {
  acquireConsoleCapture,
  releaseConsoleCapture,
} from './console-capture';
import {
  drainBulkQueue,
  dropQueuedOnShutdown,
  type BulkQueueState,
} from './bulk-queue';
import {
  runScheduledJob,
  type CronzivoLogger,
  type RunnerContext,
  type RunningExecution,
} from './runner';
import { CronSchedulerAdapter } from './scheduler';

export type { CronzivoLogger } from './runner';

export interface CronManagerOptions {
  config: CronzivoConfig;
  store: CronStore;
  jobs?: readonly CronJobDefinition[];
  logger?: CronzivoLogger;
}

export class CronManager {
  readonly config: CronzivoConfig;
  readonly store: CronStore;
  private readonly jobs = new Map<string, CronJobDefinition>();
  private readonly scheduler: CronSchedulerAdapter;
  private readonly running = new Map<string, RunningExecution>();
  private readonly bulkState: BulkQueueState = {
    queued: new Map(),
    bulkQueue: [],
    bulkRunning: new Set(),
  };
  private readonly logger: Required<CronzivoLogger>;
  private readonly rc: RunnerContext;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private started = false;
  private disabled = false;
  private fallback = false;
  private stopping = false;
  private initPromise: Promise<void> | null = null;
  private consoleCaptureAcquired = false;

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
    this.rc = {
      config: this.config,
      store: this.store,
      logger: this.logger,
      running: this.running,
      isStopping: () => this.stopping,
      ensureSchedule: (job) => this.ensureSchedule(job),
      onBulkComplete: (jobId) => {
        this.bulkState.bulkRunning.delete(jobId);
        void drainBulkQueue(
          this.rc,
          this.bulkState,
          this.jobs,
          (id) => this.leaseHeld(id),
        );
      },
    };
    for (const job of options.jobs ?? []) this.addJob(job);
  }

  protected async ensureReady(): Promise<void> {
    this.initPromise ??= this.store.init();
    await this.initPromise;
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
    if (
      !this.consoleCaptureAcquired &&
      [...this.jobs.values()].some((job) => job.captureConsole)
    ) {
      acquireConsoleCapture();
      this.consoleCaptureAcquired = true;
    }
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
        () => runScheduledJob(this.rc, this.jobs.get(job.id), job.id),
      );
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
    this.scheduler.stopAll();
    if (this.consoleCaptureAcquired) {
      releaseConsoleCapture();
      this.consoleCaptureAcquired = false;
    }
    this.started = false;
    this.disabled = false;
    this.fallback = false;
    await dropQueuedOnShutdown(this.rc, this.bulkState);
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
      throw new CronzivoError(500, 'INTERNAL_ERROR', 'Failed to initialise job schedule');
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
          () => runScheduledJob(this.rc, this.jobs.get(job.id), job.id),
        );
      }
    }
    for (const id of this.scheduler.registeredIds()) {
      const row = byId.get(id);
      if (!row || !row.enabled) this.scheduler.unregister(id);
    }
  }

  private async leaseHeld(jobId: string): Promise<boolean> {
    await this.ensureReady();
    return this.store.isLeaseHeld(jobId, new Date());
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
    let launched = 0;
    for (const job of this.jobs.values()) {
      if (!job.capabilities.run || this.running.has(job.id) || this.bulkState.queued.has(job.id)) {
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
        await runScheduledJob(this.rc, job, job.id);
        launched += 1;
      }
    }
    return launched;
  }

  private lifecycleDeps() {
    return {
      rc: this.rc,
      findJob: (id: string) => this.jobs.get(id),
      isQueued: (id: string) => this.bulkState.queued.has(id),
      leaseHeld: (id: string) => this.leaseHeld(id),
      reconcile: () => this.reconcile(),
    };
  }

  private scheduleDeps() {
    return {
      rc: this.rc,
      findJob: (id: string) => this.jobs.get(id),
      reconcile: () => this.reconcile(),
      getJob: (id: string) => this.getJob(id),
    };
  }

  private bulkDeps() {
    return {
      rc: this.rc,
      state: this.bulkState,
      jobs: this.jobs,
      leaseHeld: (id: string) => this.leaseHeld(id),
      startJob: (id: string, audit: ManagementAuditContext, cmd: string) =>
        this.startJob(id, audit, cmd),
      stopJob: (id: string, audit: ManagementAuditContext, cmd: string) =>
        this.stopJob(id, audit, cmd),
    };
  }

  startJob(jobId: string, audit: ManagementAuditContext, command = 'START'): Promise<StartResult> {
    return executeStartJob(this.lifecycleDeps(), jobId, audit, command);
  }
  stopJob(jobId: string, audit: ManagementAuditContext, command = 'STOP'): Promise<StopResult> {
    return executeStopJob(this.lifecycleDeps(), jobId, audit, command);
  }
  runManual(jobId: string, audit: ManagementAuditContext, command = 'RUN'): Promise<RunAccepted> {
    return executeRunManual(this.lifecycleDeps(), jobId, audit, command);
  }
  scheduleDryRun(expression: string, timezone: string): SchedulePreview {
    return buildScheduleDryRun(expression, timezone);
  }
  updateSchedule(
    jobId: string,
    input: { expression: string; timezone: string; expectedVersion?: number; dryRun: boolean },
    audit: ManagementAuditContext,
  ): Promise<JobView | SchedulePreview> {
    return executeUpdateSchedule(this.scheduleDeps(), jobId, input, audit);
  }
  resetSchedule(jobId: string, audit: ManagementAuditContext): Promise<JobView> {
    return executeResetSchedule(this.scheduleDeps(), jobId, audit);
  }
  bulkStart(input: { jobIds: unknown; audit: ManagementAuditContext }): Promise<BulkResult> {
    return executeBulkStart(this.bulkDeps(), input);
  }
  bulkStop(input: { jobIds: unknown; audit: ManagementAuditContext }): Promise<BulkResult> {
    return executeBulkStop(this.bulkDeps(), input);
  }
  bulkRun(input: { jobIds: unknown; audit: ManagementAuditContext }): Promise<BulkResult> {
    return executeBulkRun(this.bulkDeps(), input);
  }

  async listJobs(): Promise<{ items: JobView[]; total: number }> {
    await this.ensureReady();
    const jobs = [...this.jobs.values()];
    const rows = await this.store.listSchedules(jobs.map((j) => j.id)).catch(() => []);
    const byId = new Map(rows.map((r) => [r.job_id, r]));
    const lastByJob = await this.store
      .getLastExecutions(jobs.map((j) => j.id))
      .catch(() => new Map<string, ExecutionDoc>());
    const items = jobs.map((job) =>
      buildJobView(
        job,
        cloneDefaults(job, byId.get(job.id)),
        lastByJob.get(job.id) ?? null,
        this.running.has(job.id),
        this.bulkState.queued.has(job.id),
      ),
    );
    return { items, total: items.length };
  }

  async getJob(jobId: string): Promise<JobView> {
    const job = this.jobs.get(jobId);
    if (!job) throw jobNotFound();
    const row = await this.ensureSchedule(job);
    const lastByJob = await this.store.getLastExecutions([job.id]);
    return buildJobView(
      job,
      row,
      lastByJob.get(job.id) ?? null,
      this.running.has(job.id),
      this.bulkState.queued.has(job.id),
    );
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
    if (!this.jobs.get(jobId)) throw jobNotFound();
    if (filter.status && !['RUNNING', 'SUCCESS', 'FAILED', 'SKIPPED'].includes(filter.status)) {
      throw validationError('Invalid status filter');
    }
    if (filter.trigger && !['SCHEDULED', 'MANUAL'].includes(filter.trigger)) {
      throw validationError('Invalid trigger filter');
    }
    if (filter.from && filter.to && filter.from > filter.to) {
      throw validationError('from must be before to');
    }
    const page = await this.store.listExecutions({ jobId, ...filter });
    return { items: page.items.map(executionView), next_cursor: page.next_cursor };
  }

  async logs(jobId: string, filter: Omit<LogFilter, 'jobId'>) {
    await this.ensureReady();
    if (!this.jobs.get(jobId)) throw jobNotFound();
    if (filter.level && !['INFO', 'WARN', 'ERROR'].includes(filter.level)) {
      throw validationError('Invalid level filter');
    }
    let executionId = filter.executionId;
    if (!executionId) {
      const latest = await this.store.getLastExecutions([jobId]);
      executionId = latest.get(jobId)?.execution_id;
      if (!executionId) return { items: [], next_cursor: null };
    }
    const page = await this.store.listLogs({ jobId, ...filter, executionId });
    return { items: page.items.map(logView), next_cursor: page.next_cursor };
  }

  async audit(jobId: string, filter: Omit<AuditFilter, 'jobId'>) {
    await this.ensureReady();
    if (!this.jobs.get(jobId)) throw jobNotFound();
    const page = await this.store.listAudit({ jobId, ...filter });
    return { items: page.items.map(auditView), next_cursor: page.next_cursor };
  }

  async globalAudit(filter: AuditFilter) {
    await this.ensureReady();
    if (filter.outcome && !['SUCCESS', 'FAILED', 'REJECTED'].includes(filter.outcome)) {
      throw validationError('Invalid outcome filter');
    }
    if (filter.from && filter.to && filter.from > filter.to) {
      throw validationError('from must be before to');
    }
    const page = await this.store.listAudit(filter);
    return { items: page.items.map(auditView), next_cursor: page.next_cursor };
  }

  capabilities() {
    return buildCapabilities();
  }

  health() {
    return buildHealth(this.started, this.fallback, this.jobs.size, this.config);
  }

  /** Exposed for tests and diagnostics. */
  debugState() {
    return {
      started: this.started,
      disabled: this.disabled,
      fallback: this.fallback,
      running: [...this.running.keys()],
      queued: [...this.bulkState.queued.keys()],
      bulkRunning: [...this.bulkState.bulkRunning],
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
