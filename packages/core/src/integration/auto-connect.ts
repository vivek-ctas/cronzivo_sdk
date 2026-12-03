import http from 'node:http';
import https from 'node:https';
import type { CronzivoConfig } from '@cronzivo/contract';
import type { CronzivoLogger } from '../runtime/manager';
import { sanitizeText } from '../util';

const DELAYS_MS = [2_000, 10_000, 30_000];
const ATTEMPT_TIMEOUT_MS = 5_000;

const postJson = (
  url: URL,
  body: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...headers,
        },
        timeout: ATTEMPT_TIMEOUT_MS,
      },
      (response) => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          data += chunk;
        });
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, body: data });
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', reject);
    request.write(body);
    request.end();
  });

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

export interface AutoConnectOptions {
  config: CronzivoConfig;
  logger?: CronzivoLogger;
  env?: NodeJS.ProcessEnv;
}

export const autoConnectProduct = async (
  options: AutoConnectOptions,
): Promise<void> => {
  const { config } = options;
  const env = options.env ?? process.env;
  const logger = options.logger ?? {};

  if (env.NODE_ENV === 'test' || !config.autoConnect.enabled) return;
  const apiUrl = config.autoConnect.apiUrl.replace(/\/+$/, '');
  if (
    !apiUrl ||
    !config.autoConnect.publicBaseUrl ||
    !config.autoConnect.productName
  ) {
    logger.warn?.(
      '[CRONZIVO] auto-connect skipped: API URL, public base URL or product name is missing',
    );
    return;
  }

  const url = new URL(`${apiUrl}/products/auto-connect`);
  const payload = JSON.stringify({
    code: config.productCode,
    name: config.autoConnect.productName,
    environment: config.environment,
    base_url: config.autoConnect.publicBaseUrl,
    management_api_prefix: config.mgmtPrefix,
  });

  for (let attempt = 0; attempt < DELAYS_MS.length; attempt += 1) {
    if (attempt > 0) await wait(DELAYS_MS[attempt] as number);
    try {
      const response = await postJson(url, payload, {
        Authorization: `Bearer ${config.apiKey}`,
      });
      if (response.status >= 200 && response.status < 300) {
        logger.info?.(
          `[CRONZIVO] auto-connect result=CONNECTED attempt=${attempt + 1}`,
        );
        return;
      }
      if (response.status === 409) {
        let registered = '';
        try {
          const parsed = JSON.parse(response.body) as {
            details?: { registered?: unknown };
          };
          registered = String(parsed.details?.registered ?? '');
        } catch {
          registered = '';
        }
        logger.warn?.(
          `[CRONZIVO] auto-connect result=MISMATCH attempt=${attempt + 1} registered=${sanitizeText(registered, 120)}`,
        );
        return;
      }
    } catch (error) {
      logger.warn?.(
        `[CRONZIVO] auto-connect attempt=${attempt + 1} failed: ${sanitizeText(error, 200)}`,
      );
    }
  }
  logger.warn?.(
    `[CRONZIVO] auto-connect result=FAILED attempts=${DELAYS_MS.length}`,
  );
};

export const AUTO_CONNECT_DELAYS_MS = DELAYS_MS;
