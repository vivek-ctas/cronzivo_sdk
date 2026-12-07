import crypto from 'node:crypto';
import {
  JOB_ID_PATTERN,
  type ManagementRequest,
  type ManagementResponse,
} from '@cronzivo/contract';
import { validationError } from '../errors';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export type RouteParams = Record<string, string>;

export interface RoutePattern {
  method: string;
  regex: RegExp;
}

const route = (method: string, regex: RegExp): RoutePattern => ({
  method,
  regex,
});

export const ROUTES = {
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

export const matches = (
  method: string,
  path: string,
  pattern: RoutePattern,
): RouteParams | null => {
  if (method !== pattern.method) return null;
  const match = path.match(pattern.regex);
  return match ? (match.groups ?? {}) : null;
};

export const header = (
  req: ManagementRequest,
  name: string,
): string | undefined => {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
};

export const requestIdOf = (req: ManagementRequest): string => {
  const incoming = header(req, 'x-request-id');
  return incoming && REQUEST_ID_PATTERN.test(incoming)
    ? incoming
    : crypto.randomUUID();
};

export const successBody = (data: unknown, requestId: string) => ({
  success: true,
  data,
  request_id: requestId,
});

export const failureBody = (
  requestId: string,
  error: { code: string; message: string; details?: Record<string, unknown> },
) => ({
  success: false,
  error,
  request_id: requestId,
});

export const validateJobId = (id: string): void => {
  if (!JOB_ID_PATTERN.test(id)) {
    throw validationError(`Invalid job id: ${id}`);
  }
};

export const rejectUnknownKeys = (
  value: Record<string, unknown>,
  allowed: readonly string[],
): void => {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw validationError(`Unknown keys: ${unknown.join(', ')}`);
  }
};

export const asBody = (value: unknown): Record<string, unknown> => {
  if (value === undefined || value === null) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('Body must be an object');
  }
  return value as Record<string, unknown>;
};

export const integerInRange = (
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

export const isoDate = (raw: string | null, name: string): Date | undefined => {
  if (raw === null) return undefined;
  const value = new Date(raw);
  if (Number.isNaN(value.getTime())) {
    throw validationError(`Invalid ${name}`);
  }
  return value;
};

export type RespondFn = (
  status: number,
  body: unknown,
  extra?: Record<string, string>,
) => ManagementResponse;

