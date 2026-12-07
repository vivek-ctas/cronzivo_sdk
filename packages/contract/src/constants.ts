export const CRONZIVO_API_VERSION = 'v1' as const;
declare const __CRONZIVO_VERSION__: string | undefined;
export const CRONZIVO_INTEGRATION_VERSION =
  typeof __CRONZIVO_VERSION__ !== 'undefined' ? __CRONZIVO_VERSION__ : '1.0.1';

export const TOKEN_ALG = 'HS256' as const;
export const TOKEN_ISSUER = 'cronzivo' as const;
export const TOKEN_SUBJECT = 'cronzivo-panel' as const;
export const TOKEN_SALT = 'cronzivo-mgmt-token-v1' as const;
export const TOKEN_MAX_TTL_SEC = 900;
export const TOKEN_CLOCK_SKEW_SEC = 60;
export const TOKEN_HEADER = { alg: TOKEN_ALG, typ: 'JWT' } as const;
export const TOKEN_HEADER_B64 = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';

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

