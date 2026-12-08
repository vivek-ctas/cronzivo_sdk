import {
  DEFAULT_BODY_LIMIT_BYTES,
  DEFAULT_BULK_RUN_CONCURRENCY,
  DEFAULT_EXECUTION_LEASE_MS,
  DEFAULT_MGMT_PREFIX,
  DEFAULT_RECONCILE_SEC,
  DEFAULT_RATE_LIMIT_PER_MINUTE,
  DEFAULT_TIMEOUT_MS,
  type CronzivoConfig,
  type EnvironmentName,
  type LogDetailConfig,
} from '@cronzivo/contract';
const ENVIRONMENTS: readonly EnvironmentName[] = [
  'DEVELOPMENT',
  'STAGING',
  'PRODUCTION',
];

const bool = (value: string | undefined, fallback: boolean): boolean => {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
};

const int = (value: string | undefined, fallback: number, min = 0): number => {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.floor(parsed));
};

const normalizePrefix = (value: string | undefined): string => {
  const raw = (value || DEFAULT_MGMT_PREFIX).trim();
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`;
  const trimmed = withSlash.replace(/\/+$/, '');
  return trimmed || '/';
};

const parseOrigins = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

const parseEnvironment = (value: string | undefined): EnvironmentName => {
  const normalized = (value || 'PRODUCTION').toUpperCase();
  return ENVIRONMENTS.includes(normalized as EnvironmentName)
    ? (normalized as EnvironmentName)
    : 'PRODUCTION';
};

const isPlaceholderKey = (value: string): boolean =>
  !value ||
  /^(change|replace|your[_-]|example|placeholder|dummy|sample|todo)/i.test(value) ||
  /placeholder|change-?me|replace-?me|your[_-]?api[_-]?key/i.test(value);

const assertStrongKey = (name: string, value: string): void => {
  if (value.length < 32 || isPlaceholderKey(value)) {
    throw new Error(
      `${name} must be at least 32 characters and not a placeholder`,
    );
  }
};

const LOG_DETAIL_VALUES: readonly LogDetailConfig[] = [
  'auto',
  'all',
  'failures',
  'minimal',
];

const parseLogDetail = (value: string | undefined): LogDetailConfig => {
  const normalized = (value || 'auto').trim().toLowerCase();
  return LOG_DETAIL_VALUES.includes(normalized as LogDetailConfig)
    ? (normalized as LogDetailConfig)
    : 'auto';
};

export interface LoadConfigInput extends Partial<Omit<CronzivoConfig, 'autoConnect'>> {
  env?: NodeJS.ProcessEnv;
  autoConnect?: Partial<CronzivoConfig['autoConnect']>;
}

export const loadConfig = (input: LoadConfigInput = {}): CronzivoConfig => {
  const env = input.env ?? process.env;
  const productCode = (
    input.productCode ??
    env.CRONZIVO_PRODUCT_CODE ??
    'DEMO_PRODUCT'
  ).toUpperCase();
  const environment =
    input.environment ?? parseEnvironment(env.CRONZIVO_ENVIRONMENT);
  const autoConnectEnabled =
    input.autoConnect?.enabled ??
    bool(env.CRONZIVO_AUTO_CONNECT, false);
  const enabled = input.enabled ?? bool(env.CRONZIVO_ENABLED, false);
  const apiKey = input.apiKey ?? env.CRONZIVO_API_KEY ?? '';
  const apiKeySecondary =
    input.apiKeySecondary ?? env.CRONZIVO_API_KEY_SECONDARY ?? '';

  if (apiKeySecondary && apiKeySecondary === apiKey) {
    throw new Error('CRONZIVO_API_KEY_SECONDARY must differ from CRONZIVO_API_KEY');
  }
  if (environment === 'PRODUCTION') {
    if (enabled || apiKey) assertStrongKey('CRONZIVO_API_KEY', apiKey);
    if (apiKeySecondary) assertStrongKey('CRONZIVO_API_KEY_SECONDARY', apiKeySecondary);
  } else {
    if (apiKey) assertStrongKey('CRONZIVO_API_KEY', apiKey);
    if (apiKeySecondary) assertStrongKey('CRONZIVO_API_KEY_SECONDARY', apiKeySecondary);
  }

  return {
    enabled,
    apiKey,
    apiKeySecondary,
    productCode,
    environment,
    allowedOrigins:
      input.allowedOrigins ?? parseOrigins(env.CRONZIVO_ALLOWED_ORIGINS),
    mgmtPrefix: normalizePrefix(input.mgmtPrefix ?? env.CRONZIVO_MGMT_PREFIX),
    bulkRunConcurrency:
      input.bulkRunConcurrency ??
      int(
        env.CRONZIVO_BULK_RUN_CONCURRENCY,
        DEFAULT_BULK_RUN_CONCURRENCY,
        1,
      ),
    executionRetentionDays:
      input.executionRetentionDays ??
      int(env.CRONZIVO_EXECUTION_RETENTION_DAYS, 30),
    logRetentionDays:
      input.logRetentionDays ?? int(env.CRONZIVO_LOG_RETENTION_DAYS, 30),
    auditRetentionDays:
      input.auditRetentionDays ?? int(env.CRONZIVO_AUDIT_RETENTION_DAYS, 90),
    reconcileSec:
      input.reconcileSec ??
      int(env.CRONZIVO_RECONCILE_SEC, DEFAULT_RECONCILE_SEC, 5),
    executionLeaseMs:
      input.executionLeaseMs ?? DEFAULT_EXECUTION_LEASE_MS,
    defaultTimeoutMs: input.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    logDetail: input.logDetail ?? parseLogDetail(env.CRONZIVO_LOG_DETAIL),
    autoConnect: {
      enabled: autoConnectEnabled,
      apiUrl:
        input.autoConnect?.apiUrl ?? env.CRONZIVO_API_URL ?? '',
      publicBaseUrl:
        input.autoConnect?.publicBaseUrl ??
        env.CRONZIVO_PUBLIC_BASE_URL ??
        '',
      productName:
        input.autoConnect?.productName ??
        env.CRONZIVO_PRODUCT_NAME ??
        '',
    },
  };
};

export const audienceOf = (config: CronzivoConfig): string =>
  `${config.productCode}|${config.environment}`;

export const limits = {
  bodyLimitBytes: DEFAULT_BODY_LIMIT_BYTES,
  rateLimitPerMinute: DEFAULT_RATE_LIMIT_PER_MINUTE,
};
