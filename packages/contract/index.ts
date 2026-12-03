/**
 * CronZivo Management API v1 + management-token v1 contract.
 *
 * This package is intentionally runtime-free apart from tiny cursor helpers.
 * The constants below are frozen by the CronZivo API contract.
 */

export const CRONZIVO_API_VERSION = 'v1' as const;
export const CRONZIVO_INTEGRATION_VERSION = '1.0.0' as const;

export const TOKEN_ALG = 'HS256' as const;
export const TOKEN_ISSUER = 'cronzivo' as const;
export const TOKEN_SUBJECT = 'cronzivo-panel' as const;
export const TOKEN_SALT = 'cronzivo-mgmt-token-v1' as const;
export const TOKEN_MAX_TTL_SEC = 900;
export const TOKEN_CLOCK_SKEW_SEC = 60;
export const TOKEN_HEADER = { alg: TOKEN_ALG, typ: 'JWT' } as const;
export const TOKEN_HEADER_B64 =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';

export const JOB_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{2,63}$/;
export const DEFAULT_MGMT_PREFIX = '/internal/cron';
export const DEFAULT_RECONCILE_SEC = 15;
export const DEFAULT_BULK_RUN_CONCURRENCY = 1;
export const DEFAULT_EXECUTION_LEASE_MS = 30 * 60 * 1000;
export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_LOG_LINE_CAP = 500;
export const DEFAULT_LOG_MESSAGE_CAP = 2000;
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 120;
export const DEFAULT_BODY_LIMIT_BYTES = 10 * 1024;

export const CRONZIVO_ERROR_CODES = [
  'VALIDATION_ERROR',
  'INVALID_CRON',
  'INVALID_TIMEZONE',
  'CONFIRMATION_REQUIRED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'JOB_NOT_FOUND',
  'JOB_ALREADY_RUNNING',
  'VERSION_CONFLICT',
  'JOB_NOT_RUNNABLE',
  'CAPABILITY_NOT_SUPPORTED',
  'SCHEDULER_UNAVAILABLE',
  'SCHEDULER_APPLY_FAILED',
  'RATE_LIMITED',
  'PAYLOAD_TOO_LARGE',
  'INTERNAL_ERROR',
] as const;

export type CronzivoErrorCode = (typeof CRONZIVO_ERROR_CODES)[number];

export interface FrozenTokenVector {
  label: string;
  key: string;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
  token: string;
}

export const TEST_KEY_K1 =
  'test-global-key-0123456789abcdef0123456789abcdef';
export const TEST_KEY_K2 =
  'rotated-global-key-fedcba9876543210fedcba9876543210';

/** Frozen vectors copied verbatim from docs/management-token.md. */
export const TOKEN_VECTORS: readonly FrozenTokenVector[] = [
  {
    label: 'vector 1 (K1, production)',
    key: TEST_KEY_K1,
    aud: 'SCANFLOW|PRODUCTION',
    iat: 1700000000,
    exp: 1700000300,
    jti: '11111111-1111-4111-8111-111111111111',
    token:
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJjcm9ueml2byIsImF1ZCI6IlNDQU5GTE9XfFBST0RVQ1RJT04iLCJzdWIiOiJjcm9ueml2by1wYW5lbCIsImlhdCI6MTcwMDAwMDAwMCwiZXhwIjoxNzAwMDAwMzAwLCJqdGkiOiIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEifQ.h6EGsM7COFHXOKYS59cUwqDl37uvdMUJDftcjJPIyKY',
  },
  {
    label: 'vector 2 (K1, staging, 900s)',
    key: TEST_KEY_K1,
    aud: 'SCANFLOW|STAGING',
    iat: 1700000000,
    exp: 1700000900,
    jti: '22222222-2222-4222-8222-222222222222',
    token:
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJjcm9ueml2byIsImF1ZCI6IlNDQU5GTE9XfFNUQUdJTkciLCJzdWIiOiJjcm9ueml2by1wYW5lbCIsImlhdCI6MTcwMDAwMDAwMCwiZXhwIjoxNzAwMDAwOTAwLCJqdGkiOiIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyMjIifQ.ANdhZF4WM59PhZIqk0oakEzSo1k5H0TP-sd7I8aezEM',
  },
  {
    label: 'vector 3 (K1, development)',
    key: TEST_KEY_K1,
    aud: 'DEMO_PRODUCT|DEVELOPMENT',
    iat: 1735689600,
    exp: 1735689900,
    jti: '33333333-3333-4333-8333-333333333333',
    token:
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJjcm9ueml2byIsImF1ZCI6IkRFTU9fUFJPRFVDVHxERVZFTE9QTUVOVCIsInN1YiI6ImNyb256aXZvLXBhbmVsIiwiaWF0IjoxNzM1Njg5NjAwLCJleHAiOjE3MzU2ODk5MDAsImp0aSI6IjMzMzMzMzMzLTMzMzMtNDMzMy04MzMzLTMzMzMzMzMzMzMzMyJ9.aj2N2RBg85EEvFsF_TvFqS26vTxIrDBiwQjZhPjqFeY',
  },
  {
    label: 'vector 4 (K2, secondary acceptance)',
    key: TEST_KEY_K2,
    aud: 'SCANFLOW|PRODUCTION',
    iat: 1700000000,
    exp: 1700000300,
    jti: '44444444-4444-4444-8444-444444444444',
    token:
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJjcm9ueml2byIsImF1ZCI6IlNDQU5GTE9XfFBST0RVQ1RJT04iLCJzdWIiOiJjcm9ueml2by1wYW5lbCIsImlhdCI6MTcwMDAwMDAwMCwiZXhwIjoxNzAwMDAwMzAwLCJqdGkiOiI0NDQ0NDQ0NC00NDQ0LTQ0NDQtODQ0NC00NDQ0NDQ0NDQ0NDQifQ.6y7G8klcmk2Gb03lTnYfXp0BEh9KN56fDCSuFDy2Bmk',
  },
] as const;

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

export interface CronJobLog {
  (level: LogLevel, message: string, data?: Record<string, unknown>): Promise<void>;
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
}

export interface WriteLogInput {
  jobId: string;
  executionId?: string | null;
  level: LogLevel;
  message: string;
  data?: Record<string, unknown> | null;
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

/**
 * Persistent store contract used by both the in-memory and MongoDB stores.
 * Implementations must be safe when bookkeeping calls fail; the manager wraps
 * log/audit/lease failures so a product handler is never blocked.
 */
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
  acquireLease(
    jobId: string,
    executionId: string,
    now: Date,
    expiresAt: Date,
  ): Promise<boolean>;
  releaseLease(jobId: string, executionId: string): Promise<void>;
  isLeaseHeld(jobId: string, now: Date): Promise<boolean>;
  createExecution(input: CreateExecutionInput): Promise<ExecutionDoc>;
  finishExecution(input: FinishExecutionInput): Promise<number>;
  getLastExecutions(jobIds: readonly string[]): Promise<Map<string, ExecutionDoc>>;
  listExecutions(filter: ExecutionFilter): Promise<Page<ExecutionDoc>>;
  writeLog(input: WriteLogInput): Promise<void>;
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
  summary: {
    total: number;
    succeeded: number;
    failed: number;
    skipped: number;
    queued?: number;
  };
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

export const encodeCursor = (parts: Array<string | number>): string =>
  Buffer.from(parts.join('|'), 'utf8').toString('base64url');

export const decodeCursor = (cursor: string): string[] => {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parts = decoded.split('|');
    if (parts.length === 0 || parts.some((part) => part === '')) {
      throw new Error('invalid cursor');
    }
    return parts;
  } catch {
    throw new Error('invalid cursor');
  }
};
