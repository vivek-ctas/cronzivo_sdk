import type { TOKEN_ISSUER } from './constants';

export interface ManagementTokenPayload {
  iss: typeof TOKEN_ISSUER;
  aud: string;
  sub: string;
  iat: number;
  exp: number;
  jti: string;
}

export type TokenFailureReason =
  | 'format'
  | 'alg'
  | 'signature'
  | 'audience'
  | 'issuer'
  | 'claims'
  | 'expired'
  | 'iat_future'
  | 'ttl';

export type TokenVerificationResult =
  | { ok: true; payload: ManagementTokenPayload }
  | { ok: false; reason: TokenFailureReason };

export type EnvironmentName = 'DEVELOPMENT' | 'STAGING' | 'PRODUCTION';
export type ExecutionStatus = 'RUNNING' | 'SUCCESS' | 'FAILED' | 'SKIPPED';
export type ExecutionTrigger = 'SCHEDULED' | 'MANUAL';
export type ExecutionTriggeredBy = 'system' | 'cronzivo-panel';
export type LogLevel = 'INFO' | 'WARN' | 'ERROR';
export type AuditOutcome = 'SUCCESS' | 'FAILED' | 'REJECTED';
export type ScheduleSource = 'default' | 'custom';

export interface JobCapabilities {
  start: boolean;
  stop: boolean;
  run: boolean;
  update_schedule: boolean;
}

export type LogDetailPolicy = 'all' | 'failures' | 'minimal';
export type LogDetailConfig = 'auto' | LogDetailPolicy;

export interface CronJobLog {
  (level: LogLevel, message: string, data?: Record<string, unknown>): Promise<void>;
  info(message: string, data?: Record<string, unknown>): Promise<void>;
  warn(message: string, data?: Record<string, unknown>): Promise<void>;
  error(message: string, data?: Record<string, unknown>): Promise<void>;
  json(obj: unknown, level?: LogLevel): Promise<void>;
}

export interface CronJobContext {
  jobId: string;
  executionId: string;
  trigger: ExecutionTrigger;
  log: CronJobLog;
  signal: AbortSignal;
}

export type CronJobHandler = (ctx: CronJobContext) => Promise<unknown> | unknown;

export interface CronJobDefinition {
  id: string;
  name: string;
  description: string;
  defaultExpression: string;
  defaultTimezone: string;
  concurrentSafe: boolean;
  timeoutMs?: number;
  logDetail?: LogDetailPolicy;
  captureConsole?: boolean;
  capabilities: JobCapabilities;
  handler: CronJobHandler;
}

export interface ManagementAuditContext {
  requestId: string;
  ip?: string | null;
  tokenJti?: string | null;
  userAgent?: string | null;
  source?: string;
  bulkId?: string | null;
}

export interface ScheduleDoc {
  _id: string;
  job_id: string;
  enabled: boolean;
  cron_expression: string;
  timezone: string;
  source: ScheduleSource;
  version: number;
  updated_by: string | null;
  lock_execution_id: string | null;
  lock_expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface ExecutionDoc {
  _id: string;
  execution_id: string;
  job_id: string;
  trigger: ExecutionTrigger;
  triggered_by: ExecutionTriggeredBy;
  status: ExecutionStatus;
  started_at: Date;
  finished_at: Date | null;
  duration_ms: number | null;
  error_message: string | null;
  summary: string | null;
  log_lines?: number;
  warn_count?: number;
  error_count?: number;
  created_at: Date;
  updated_at: Date;
}

export interface LogDoc {
  _id: string;
  job_id: string;
  execution_id: string | null;
  seq: number;
  level: LogLevel;
  message: string;
  data: Record<string, unknown> | null;
  ts: Date;
  created_at: Date;
  updated_at: Date;
}

export interface AuditActorDoc {
  source: string;
  token_jti: string | null;
  ip: string | null;
  user_agent: string | null;
}

export interface AuditDoc {
  _id: string;
  job_id: string;
  command: string;
  actor: AuditActorDoc;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  bulk_id: string | null;
  request_id: string;
  outcome: AuditOutcome;
  error_code: string | null;
  ts: Date;
  created_at: Date;
  updated_at: Date;
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export interface ExecutionFilter {
  jobId: string;
  limit: number;
  cursor?: string;
  status?: ExecutionStatus;
  trigger?: ExecutionTrigger;
  from?: Date;
  to?: Date;
}

export interface LogFilter {
  jobId: string;
  limit: number;
  cursor?: string;
  executionId?: string;
  level?: LogLevel;
}

export interface AuditFilter {
  jobId?: string;
  limit: number;
  cursor?: string;
  command?: string;
  outcome?: AuditOutcome;
  from?: Date;
  to?: Date;
}

export interface CreateExecutionInput {
  jobId: string;
  executionId: string;
  trigger: ExecutionTrigger;
  triggeredBy: ExecutionTriggeredBy;
  status?: 'RUNNING' | 'SKIPPED';
  summary?: string | null;
}

export interface FinishExecutionInput {
  executionId: string;
  status: 'SUCCESS' | 'FAILED';
  startedAt: Date;
  summary?: string | null;
  errorMessage?: string | null;
  logLines?: number;
  warnCount?: number;
  errorCount?: number;
}

export interface WriteLogInput {
  jobId: string;
  executionId?: string | null;
  level: LogLevel;
  message: string;
  data?: Record<string, unknown> | null;
  seq?: number;
  ts?: Date;
}

export interface WriteAuditInput {
  jobId: string;
  command: string;
  outcome: AuditOutcome;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  errorCode?: string | null;
  bulkId?: string | null;
  context: ManagementAuditContext;
}

export interface CronStore {
  init(): Promise<void>;
  close(): Promise<void>;
  seedSchedules(jobs: readonly CronJobDefinition[]): Promise<void>;
  getSchedule(jobId: string): Promise<ScheduleDoc | null>;
  listSchedules(jobIds: readonly string[]): Promise<ScheduleDoc[]>;
  setScheduleEnabled(jobId: string, enabled: boolean): Promise<ScheduleDoc | null>;
  updateSchedule(
    jobId: string,
    patch: Pick<ScheduleDoc, 'cron_expression' | 'timezone' | 'source' | 'updated_by'> & {
      expectedVersion?: number;
    },
  ): Promise<ScheduleDoc | null>;
  acquireLease(jobId: string, executionId: string, now: Date, expiresAt: Date): Promise<boolean>;
  releaseLease(jobId: string, executionId: string): Promise<void>;
  isLeaseHeld(jobId: string, now: Date): Promise<boolean>;
  createExecution(input: CreateExecutionInput): Promise<ExecutionDoc>;
  finishExecution(input: FinishExecutionInput): Promise<number>;
  getLastExecutions(jobIds: readonly string[]): Promise<Map<string, ExecutionDoc>>;
  listExecutions(filter: ExecutionFilter): Promise<Page<ExecutionDoc>>;
  writeLog(input: WriteLogInput): Promise<void>;
  writeLogs?(inputs: readonly WriteLogInput[]): Promise<void>;
  listLogs(filter: LogFilter): Promise<Page<LogDoc>>;
  writeAudit(input: WriteAuditInput): Promise<void>;
  listAudit(filter: AuditFilter): Promise<Page<AuditDoc>>;
}

export interface ScheduleView {
  expression: string;
  timezone: string;
  source: ScheduleSource;
  default_expression: string;
  default_timezone: string;
  version: number;
  updated_at: string | null;
  updated_by: string | null;
}

export interface ExecutionSummaryView {
  execution_id: string;
  status: ExecutionStatus;
  trigger: ExecutionTrigger;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
}

export interface JobView {
  id: string;
  name: string;
  description: string;
  schedule: ScheduleView;
  scheduling: 'ACTIVE' | 'STOPPED';
  execution: 'IDLE' | 'RUNNING';
  queued?: boolean;
  next_run_at: string | null;
  last_execution: ExecutionSummaryView | null;
  runtime: 'nodejs';
  scheduler: 'cron-parser';
  capabilities: JobCapabilities;
}

export interface ExecutionView {
  execution_id: string;
  job_id: string;
  trigger: ExecutionTrigger;
  triggered_by: ExecutionTriggeredBy;
  status: ExecutionStatus;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  error_message: string | null;
  error: { message: string } | null;
  summary: string | null;
  log_lines?: number;
  warn_count?: number;
  error_count?: number;
}

export interface LogView {
  seq: number;
  ts: string;
  level: LogLevel;
  message: string;
  execution_id: string | null;
  data: Record<string, unknown> | null;
}

export interface AuditView {
  id: string;
  job_id: string;
  command: string;
  actor: AuditActorDoc;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  bulk_id: string | null;
  request_id: string;
  outcome: AuditOutcome;
  error_code: string | null;
  ts: string;
}

export interface BulkItemResult {
  job_id: string;
  ok: boolean;
  changed?: boolean;
  code?: string;
  message?: string;
  execution_id?: string;
  status?: 'RUNNING' | 'QUEUED';
}

export interface BulkResult {
  results: BulkItemResult[];
  summary: { total: number; succeeded: number; failed: number; skipped: number; queued?: number };
}

export interface StartResult {
  id: string;
  scheduling: 'ACTIVE';
  changed: boolean;
  next_run_at: string | null;
}

export interface StopResult {
  id: string;
  scheduling: 'STOPPED';
  changed: boolean;
  execution_in_progress: boolean;
}

export interface RunAccepted {
  job_id: string;
  execution_id: string;
  status: 'RUNNING';
  accepted_at: string;
}

export interface SchedulePreview {
  valid: true;
  normalized_expression: string;
  expression: string;
  timezone: string;
  next_runs: string[];
}

export interface CronzivoConfig {
  enabled: boolean;
  apiKey: string;
  apiKeySecondary: string;
  productCode: string;
  environment: EnvironmentName;
  allowedOrigins: string[];
  mgmtPrefix: string;
  bulkRunConcurrency: number;
  executionRetentionDays: number;
  logRetentionDays: number;
  auditRetentionDays: number;
  reconcileSec: number;
  executionLeaseMs: number;
  defaultTimeoutMs: number;
  logDetail?: LogDetailConfig;
  autoConnect: {
    enabled: boolean;
    apiUrl: string;
    publicBaseUrl: string;
    productName: string;
  };
}

export type ManagementRequest = {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  ip?: string;
};

export interface ManagementResponse {
  status: number;
  headers: Record<string, string>;
  body?: unknown;
}

