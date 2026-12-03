import {
  DEFAULT_BODY_LIMIT_BYTES,
  type CronzivoErrorCode,
} from '@cronzivo/contract';
import type { CronValidationError } from './cron/cron';

export class CronzivoError extends Error {
  readonly statusCode: number;
  readonly code: CronzivoErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: CronzivoErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'CronzivoError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const validationError = (message = 'Invalid request') =>
  new CronzivoError(400, 'VALIDATION_ERROR', message);

export const jobNotFound = () =>
  new CronzivoError(404, 'JOB_NOT_FOUND', 'Unknown job id');

export const capabilityNotSupported = () =>
  new CronzivoError(
    501,
    'CAPABILITY_NOT_SUPPORTED',
    'Operation is not supported by this product',
  );

export const confirmationRequired = () =>
  new CronzivoError(
    400,
    'CONFIRMATION_REQUIRED',
    'confirm:true is required for bulk operations',
  );

export const payloadTooLarge = () =>
  new CronzivoError(
    413,
    'PAYLOAD_TOO_LARGE',
    `Request body exceeds ${DEFAULT_BODY_LIMIT_BYTES / 1024} KB`,
  );

export const mapCronValidation = (error: unknown): CronzivoError => {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error.code === 'INVALID_CRON' || error.code === 'INVALID_TIMEZONE')
  ) {
    const candidate = error as CronValidationError;
    return new CronzivoError(400, candidate.code, candidate.message);
  }
  return validationError(
    error instanceof Error ? error.message : 'Invalid cron expression',
  );
};
