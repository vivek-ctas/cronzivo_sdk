import crypto from 'node:crypto';
import {
  DEFAULT_BODY_LIMIT_BYTES,
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  JOB_ID_PATTERN,
  type CronzivoConfig,
  type ManagementRequest,
  type ManagementResponse,
} from '@cronzivo/contract';
import { audienceOf } from '../config/config';
import type { CronManager, CronzivoLogger } from '../runtime/manager';
import { verifyBearerToken } from '../security/token';
import { sanitizeText } from '../util';
import {
  confirmationRequired,
  CronzivoError,
  payloadTooLarge,
  validationError,
} from '../errors';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export interface ManagementHandlerOptions {
  manager: CronManager;
  config?: CronzivoConfig;
  logger?: CronzivoLogger;
}

type Parameters = Record<string, string>;

const header = (
  req: ManagementRequest,
  name: string,
): string | undefined => {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
};

const requestIdOf = (req: ManagementRequest): string => {
  const incoming = header(req, 'x-request-id');
  return incoming && REQUEST_ID_PATTERN.test(incoming)
    ? incoming
    : crypto.randomUUID();
};

const successBody = (data: unknown, requestId: string) => ({
  success: true,
  data,
  request_id: requestId,
});

const failureBody = (
  requestId: string,
  error: { code: string; message: string; details?: Record<string, unknown> },
) => ({
  success: false,
  error,
  request_id: requestId,
});

const validateJobId = (id: string): void => {
  if (!JOB_ID_PATTERN.test(id)) {
    throw validationError(`Invalid job id: ${id}`);
  }
};

const rejectUnknownKeys = (
  value: Record<string, unknown>,
  allowed: readonly string[],
): void => {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw validationError(`Unknown keys: ${unknown.join(', ')}`);
  }
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const asBody = (value: unknown): Record<string, unknown> => {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw validationError('Body must be an object');
  return value;
};

const integerInRange = (
  raw: string | null,
  name: string,
  min: number,
  max: number,
  fallback?: number,
): number => {
  if (raw === null) {
    if (fallback !== undefined) return fallback;
    throw validationError(`${name} is required`);
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw validationError(`Invalid ${name}`);
  }
  return value;
};

const isoDate = (raw: string | null, name: string): Date | undefined => {
  if (raw === null) return undefined;
  const value = new Date(raw);
  if (Number.isNaN(value.getTime())) {
    throw validationError(`Invalid ${name}`);
  }
  return value;
};

const matches = (
  method: string,
  path: string,
  pattern: RoutePattern,
): Parameters | null => {
  if (method !== pattern.method) return null;
  const match = path.match(pattern.regex);
  return match ? (match.groups ?? {}) : null;
};

interface RoutePattern {
  method: string;
  regex: RegExp;
}

const route = (method: string, regex: RegExp): RoutePattern => ({
  method,
  regex,
});

const ROUTES = {
  health: route('GET', /^\/health$/),
  capabilities: route('GET', /^\/capabilities$/),
  jobs: route('GET', /^\/jobs$/),
  jobStatus: route('GET', /^\/jobs\/(?<id>[^/]+)\/status$/),
  jobExecutions: route('GET', /^\/jobs\/(?<id>[^/]+)\/executions$/),
  jobLogs: route('GET', /^\/jobs\/(?<id>[^/]+)\/logs$/),
  jobAudit: route('GET', /^\/jobs\/(?<id>[^/]+)\/audit$/),
  job: route('GET', /^\/jobs\/(?<id>[^/]+)$/),
  globalAudit: route('GET', /^\/audit$/),
  start: route('POST', /^\/jobs\/(?<id>[^/]+)\/start$/),
  stop: route('POST', /^\/jobs\/(?<id>[^/]+)\/stop$/),
  run: route('POST', /^\/jobs\/(?<id>[^/]+)\/run$/),
  cancel: route('POST', /^\/jobs\/(?<id>[^/]+)\/cancel$/),
  reset: route('POST', /^\/jobs\/(?<id>[^/]+)\/schedule\/reset$/),
  schedule: route('PATCH', /^\/jobs\/(?<id>[^/]+)\/schedule$/),
  bulkStart: route('POST', /^\/bulk\/start$/),
  bulkStop: route('POST', /^\/bulk\/stop$/),
  bulkRun: route('POST', /^\/bulk\/run$/),
} as const;

export const createManagementHandler = (
  options: ManagementHandlerOptions,
): ((req: ManagementRequest) => Promise<ManagementResponse>) => {
  const { manager } = options;
  const config = options.config ?? manager.config;
  const logger = options.logger ?? {};
  const audience = audienceOf(config);
  const keys = [config.apiKey, config.apiKeySecondary].filter(Boolean);
  const rateBuckets = new Map<string, { start: number; count: number }>();

  return async (req) => {
    const requestId = requestIdOf(req);
    const headers: Record<string, string> = {
      'X-Request-Id': requestId,
      'Access-Control-Expose-Headers': 'X-Request-Id',
    };
    const respond = (
      status: number,
      body: unknown,
      extra?: Record<string, string>,
    ): ManagementResponse => ({
      status,
      headers: { ...headers, ...extra },
      body,
    });
    const fail = (
      status: number,
      code: string,
      message: string,
      details?: Record<string, unknown>,
    ): ManagementResponse =>
      respond(status, failureBody(requestId, { code, message, details }));

    const origin = header(req, 'origin');
    const originAllowed = Boolean(
      origin && config.allowedOrigins.includes(origin),
    );
    if (originAllowed) {
      headers['Access-Control-Allow-Origin'] = origin as string;
      headers['Vary'] = 'Origin';
    }

    if (req.method.toUpperCase() === 'OPTIONS') {
      if (origin && !originAllowed) return respond(403, undefined);
      headers['Access-Control-Allow-Methods'] = 'GET, POST, PATCH, OPTIONS';
      headers['Access-Control-Allow-Headers'] =
        'Authorization, Content-Type, X-Request-Id';
      headers['Access-Control-Max-Age'] = '600';
      return respond(204, undefined);
    }

    const bucketKey = req.ip ?? header(req, 'x-forwarded-for') ?? 'unknown';
    const minute = Math.floor(Date.now() / 60_000);
    let bucket = rateBuckets.get(bucketKey);
    if (!bucket || bucket.start !== minute) {
      bucket = { start: minute, count: 0 };
      rateBuckets.set(bucketKey, bucket);
    }
    bucket.count += 1;
    if (bucket.count > DEFAULT_RATE_LIMIT_PER_MINUTE) {
      return fail(429, 'RATE_LIMITED', 'Too many management requests');
    }

    const auth = verifyBearerToken({
      authorization: header(req, 'authorization'),
      keys,
      expectedAud: audience,
    });
    if (!auth.ok) {
      logger.warn?.(`[CRONZIVO] management token rejected: ${auth.reason}`);
      return fail(401, 'UNAUTHORIZED', 'Unauthorized');
    }

    let body: Record<string, unknown>;
    try {
      body = asBody(req.body);
      const serialized = JSON.stringify(body);
      if (serialized && Buffer.byteLength(serialized, 'utf8') > DEFAULT_BODY_LIMIT_BYTES) {
        throw payloadTooLarge();
      }
    } catch (error) {
      if (error instanceof CronzivoError) {
        return fail(
          error.statusCode,
          error.code,
          error.message,
          error.details,
        );
      }
      return fail(400, 'VALIDATION_ERROR', 'Invalid JSON body');
    }

    const audit = {
      requestId,
      ip: req.ip ?? header(req, 'x-forwarded-for') ?? null,
      tokenJti: auth.payload.jti,
      userAgent: header(req, 'user-agent') ?? null,
      source: 'cronzivo-panel',
    };
    const method = req.method.toUpperCase();
    const path = req.path.replace(/\/+$/, '') || '/';
    const query = req.query;

    try {
      if (matches(method, path, ROUTES.health)) {
        return respond(200, successBody(manager.health(), requestId));
      }
      if (matches(method, path, ROUTES.capabilities)) {
        return respond(200, successBody(manager.capabilities(), requestId));
      }
      if (matches(method, path, ROUTES.jobs)) {
        return respond(200, successBody(await manager.listJobs(), requestId));
      }

      const globalAuditParams = matches(method, path, ROUTES.globalAudit);
      if (globalAuditParams) {
        rejectUnknownKeys(Object.fromEntries(query), [
          'job_id',
          'limit',
          'cursor',
          'command',
          'outcome',
          'from',
          'to',
        ]);
        const jobId = query.get('job_id') ?? undefined;
        if (jobId) validateJobId(jobId);
        const page = await manager.globalAudit({
          jobId,
          limit: integerInRange(query.get('limit'), 'limit', 1, 200, 50),
          cursor: query.get('cursor') ?? undefined,
          command: query.get('command') ?? undefined,
          outcome: (query.get('outcome') ?? undefined) as
            | 'SUCCESS'
            | 'FAILED'
            | 'REJECTED'
            | undefined,
          from: isoDate(query.get('from'), 'from'),
          to: isoDate(query.get('to'), 'to'),
        });
        return respond(200, successBody(page, requestId));
      }

      const bulkRoute = (
        name: 'bulkStart' | 'bulkStop' | 'bulkRun',
      ): { ids: string[] | null | undefined } | undefined => {
        const params = matches(method, path, ROUTES[name]);
        if (!params) return undefined;
        rejectUnknownKeys(body, ['job_ids', 'confirm']);
        if (body.confirm !== true) throw confirmationRequired();
        if (
          body.job_ids !== undefined &&
          body.job_ids !== null &&
          (!Array.isArray(body.job_ids) ||
            body.job_ids.length === 0 ||
            body.job_ids.some(
              (id) => typeof id !== 'string' || !JOB_ID_PATTERN.test(id),
            ))
        ) {
          throw validationError('Invalid job_ids');
        }
        return { ids: body.job_ids as string[] | null | undefined };
      };

      const bulkStart = bulkRoute('bulkStart');
      if (bulkStart) {
        return respond(
          200,
          successBody(
            await manager.bulkStart({ jobIds: bulkStart.ids, audit }),
            requestId,
          ),
        );
      }
      const bulkStop = bulkRoute('bulkStop');
      if (bulkStop) {
        return respond(
          200,
          successBody(
            await manager.bulkStop({ jobIds: bulkStop.ids, audit }),
            requestId,
          ),
        );
      }
      const bulkRun = bulkRoute('bulkRun');
      if (bulkRun) {
        return respond(
          202,
          successBody(
            await manager.bulkRun({ jobIds: bulkRun.ids, audit }),
            requestId,
          ),
        );
      }

      const jobStatusParams = matches(method, path, ROUTES.jobStatus);
      if (jobStatusParams) {
        validateJobId(jobStatusParams.id as string);
        return respond(
          200,
          successBody(
            await manager.getStatus(jobStatusParams.id as string),
            requestId,
          ),
        );
      }

      const executionsParams = matches(method, path, ROUTES.jobExecutions);
      if (executionsParams) {
        validateJobId(executionsParams.id as string);
        rejectUnknownKeys(Object.fromEntries(query), [
          'limit',
          'cursor',
          'status',
          'trigger',
          'from',
          'to',
        ]);
        const page = await manager.executions(executionsParams.id as string, {
          limit: integerInRange(query.get('limit'), 'limit', 1, 200, 50),
          cursor: query.get('cursor') ?? undefined,
          status: (query.get('status') ?? undefined) as
            | 'RUNNING'
            | 'SUCCESS'
            | 'FAILED'
            | 'SKIPPED'
            | undefined,
          trigger: (query.get('trigger') ?? undefined) as
            | 'SCHEDULED'
            | 'MANUAL'
            | undefined,
          from: isoDate(query.get('from'), 'from'),
          to: isoDate(query.get('to'), 'to'),
        });
        return respond(200, successBody(page, requestId));
      }

      const logsParams = matches(method, path, ROUTES.jobLogs);
      if (logsParams) {
        validateJobId(logsParams.id as string);
        rejectUnknownKeys(Object.fromEntries(query), [
          'limit',
          'cursor',
          'execution_id',
          'level',
        ]);
        const page = await manager.logs(logsParams.id as string, {
          limit: integerInRange(query.get('limit'), 'limit', 1, 200, 50),
          cursor: query.get('cursor') ?? undefined,
          executionId: query.get('execution_id') ?? undefined,
          level: (query.get('level') ?? undefined) as
            | 'INFO'
            | 'WARN'
            | 'ERROR'
            | undefined,
        });
        return respond(200, successBody(page, requestId));
      }

      const auditParams = matches(method, path, ROUTES.jobAudit);
      if (auditParams) {
        validateJobId(auditParams.id as string);
        rejectUnknownKeys(Object.fromEntries(query), [
          'limit',
          'cursor',
          'command',
        ]);
        const page = await manager.audit(auditParams.id as string, {
          limit: integerInRange(query.get('limit'), 'limit', 1, 200, 50),
          cursor: query.get('cursor') ?? undefined,
          command: query.get('command') ?? undefined,
        });
        return respond(200, successBody(page, requestId));
      }

      const jobParams = matches(method, path, ROUTES.job);
      if (jobParams) {
        validateJobId(jobParams.id as string);
        return respond(
          200,
          successBody(await manager.getJob(jobParams.id as string), requestId),
        );
      }

      const startParams = matches(method, path, ROUTES.start);
      if (startParams) {
        validateJobId(startParams.id as string);
        rejectUnknownKeys(body, []);
        return respond(
          200,
          successBody(
            await manager.startJob(startParams.id as string, audit),
            requestId,
          ),
        );
      }
      const stopParams = matches(method, path, ROUTES.stop);
      if (stopParams) {
        validateJobId(stopParams.id as string);
        rejectUnknownKeys(body, []);
        return respond(
          200,
          successBody(
            await manager.stopJob(stopParams.id as string, audit),
            requestId,
          ),
        );
      }
      const runParams = matches(method, path, ROUTES.run);
      if (runParams) {
        validateJobId(runParams.id as string);
        rejectUnknownKeys(body, []);
        return respond(
          202,
          successBody(
            await manager.runManual(runParams.id as string, audit),
            requestId,
          ),
        );
      }
      const cancelParams = matches(method, path, ROUTES.cancel);
      if (cancelParams) {
        validateJobId(cancelParams.id as string);
        return fail(
          501,
          'CAPABILITY_NOT_SUPPORTED',
          'Operation is not supported by this product',
        );
      }
      const resetParams = matches(method, path, ROUTES.reset);
      if (resetParams) {
        validateJobId(resetParams.id as string);
        rejectUnknownKeys(body, []);
        return respond(
          200,
          successBody(
            await manager.resetSchedule(resetParams.id as string, audit),
            requestId,
          ),
        );
      }

      const scheduleParams = matches(method, path, ROUTES.schedule);
      if (scheduleParams) {
        validateJobId(scheduleParams.id as string);
        rejectUnknownKeys(body, [
          'expression',
          'timezone',
          'expected_version',
          'dry_run',
        ]);
        if (
          typeof body.expression !== 'string' ||
          typeof body.timezone !== 'string' ||
          !body.expression.trim() ||
          !body.timezone.trim()
        ) {
          throw validationError('expression and timezone are required');
        }
        if (
          body.expected_version !== undefined &&
          (!Number.isInteger(body.expected_version) ||
            (body.expected_version as number) < 1)
        ) {
          throw validationError('Invalid expected_version');
        }
        if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') {
          throw validationError('Invalid dry_run');
        }
        const result = await manager.updateSchedule(
          scheduleParams.id as string,
          {
            expression: body.expression,
            timezone: body.timezone,
            expectedVersion: body.expected_version as number | undefined,
            dryRun: body.dry_run === true,
          },
          audit,
        );
        return respond(200, successBody(result, requestId));
      }

      return fail(
        404,
        'JOB_NOT_FOUND',
        `Not found: ${method} ${req.path}`,
      );
    } catch (error) {
      if (error instanceof CronzivoError) {
        return fail(
          error.statusCode,
          error.code,
          error.message,
          error.details,
        );
      }
      logger.error?.(
        `[CRONZIVO] ${method} ${req.path} failed: ${sanitizeText(error, 300)}`,
      );
      return fail(500, 'INTERNAL_ERROR', 'Internal server error');
    }
  };
};
