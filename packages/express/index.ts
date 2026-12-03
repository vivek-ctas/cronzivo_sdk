import crypto from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  DEFAULT_BODY_LIMIT_BYTES,
  JOB_ID_PATTERN,
  type CronJobDefinition,
  type CronStore,
  type CronzivoConfig,
  type ManagementRequest,
} from '@cronzivo/contract';
import {
  autoConnectProduct,
  createManagementHandler,
  CronManager,
  loadConfig,
  MemoryCronStore,
  sanitizeText,
  type CronzivoLogger,
  type LoadConfigInput,
} from '@cronzivo/core';

export interface CreateCronzivoOptions {
  config?: LoadConfigInput;
  store?: CronStore;
  jobs?: readonly CronJobDefinition[];
  logger?: CronzivoLogger;
  /** Override environment lookup for auto-connect and enabled. */
  env?: NodeJS.ProcessEnv;
}

export interface CronzivoInstance {
  config: CronzivoConfig;
  manager: CronManager;
  store: CronStore;
  job(definition: CronJobDefinition): CronzivoInstance;
  router(): express.Router;
  start(options?: { strict?: boolean; autoConnect?: boolean }): Promise<CronzivoInstance>;
  stop(): Promise<void>;
  tick(now?: Date): Promise<number>;
}

const requestId = (req: Request): string => {
  const incoming = req.header('x-request-id');
  return incoming && /^[A-Za-z0-9._:-]{1,128}$/.test(incoming)
    ? incoming
    : crypto.randomUUID();
};

const failure = (
  res: Response,
  status: number,
  code: string,
  message: string,
  id: string,
): void => {
  res.status(status).json({
    success: false,
    error: { code, message },
    request_id: id,
  });
};

export interface ExpressRouterOptions {
  manager: CronManager;
  config?: CronzivoConfig;
  logger?: CronzivoLogger;
}

export const createExpressRouter = (
  options: ExpressRouterOptions,
): express.Router => {
  const router = express.Router();
  const config = options.config ?? options.manager.config;
  const handler = createManagementHandler({
    manager: options.manager,
    config,
    logger: options.logger,
  });

  router.use(express.json({ limit: `${DEFAULT_BODY_LIMIT_BYTES}b` }));

  router.use(
    (error: any, req: Request, res: Response, next: NextFunction): void => {
      if (res.headersSent) {
        next(error);
        return;
      }
      const id = requestId(req);
      res.setHeader('X-Request-Id', id);
      if (error?.type === 'entity.too.large' || error?.status === 413) {
        failure(
          res,
          413,
          'PAYLOAD_TOO_LARGE',
          `Request body exceeds ${DEFAULT_BODY_LIMIT_BYTES / 1024} KB`,
          id,
        );
        return;
      }
      if (error?.type === 'entity.parse.failed') {
        failure(res, 400, 'VALIDATION_ERROR', 'Invalid JSON body', id);
        return;
      }
      failure(res, 500, 'INTERNAL_ERROR', 'Internal server error', id);
    },
  );

  router.use(async (req: Request, res: Response, next: NextFunction) => {
    try {
      const url = new URL(req.originalUrl, 'http://localhost');
      const rawPath = (req.baseUrl && req.baseUrl !== '/')
        ? req.originalUrl.slice(req.baseUrl.length).split('?')[0] || '/'
        : req.path;
      const prefix = config.mgmtPrefix;
      const path = rawPath === prefix
        ? '/'
        : rawPath.startsWith(`${prefix}/`)
          ? rawPath.slice(prefix.length) || '/'
          : rawPath;
      const headers: Record<string, string | string[] | undefined> = {
        ...req.headers,
        authorization: req.header('authorization'),
        origin: req.header('origin'),
        'x-request-id': req.header('x-request-id'),
        'user-agent': req.header('user-agent'),
        'x-forwarded-for': req.header('x-forwarded-for'),
      };
      const request: ManagementRequest = {
        method: req.method,
        path,
        query: url.searchParams,
        headers,
        body: req.body,
        ip: req.ip ?? req.socket.remoteAddress ?? undefined,
      };
      const response = await handler(request);
      for (const [name, value] of Object.entries(response.headers)) {
        res.setHeader(name, value);
      }
      res.status(response.status);
      if (response.body === undefined) {
        res.end();
        return;
      }
      res.json(response.body);
    } catch (error) {
      options.logger?.error?.(
        `[CRONZIVO] express handler failed: ${sanitizeText(error, 300)}`,
      );
      if (!res.headersSent) {
        failure(
          res,
          500,
          'INTERNAL_ERROR',
          'Internal server error',
          requestId(req),
        );
      } else {
        next(error);
      }
    }
  });

  return router;
};

export const createCronzivo = (
  options: CreateCronzivoOptions = {},
): CronzivoInstance => {
  const env = options.env ?? process.env;
  const config = loadConfig({
    ...(options.config ?? {}),
    env,
  });
  const store = options.store ?? new MemoryCronStore();
  const manager = new CronManager({
    config,
    store,
    jobs: options.jobs ?? [],
    logger: options.logger,
  });
  let mounted: express.Router | null = null;

  const instance: CronzivoInstance = {
    config,
    manager,
    store,
    job(definition) {
      if (
        !JOB_ID_PATTERN.test(definition.id) ||
        manager.getJobDefinition(definition.id)
      ) {
        throw new Error(`Invalid or duplicate job id: ${definition.id}`);
      }
      manager.addJob(definition);
      return instance;
    },
    router() {
      if (!mounted) {
        mounted = createExpressRouter({
          manager,
          config,
          logger: options.logger,
        });
      }
      return mounted;
    },
    async start(startOptions = {}) {
      try {
        await manager.start();
        if (startOptions.autoConnect !== false) {
          void autoConnectProduct({
            config,
            logger: options.logger,
            env,
          });
        }
      } catch (error) {
        if (startOptions.strict) throw error;
        options.logger?.error?.(
          `[CRONZIVO] start failed: ${sanitizeText(error, 300)}`,
        );
      }
      return instance;
    },
    async stop() {
      await manager.stop();
    },
    tick(now) {
      return manager.tick(now);
    },
  };

  return instance;
};

export { CronManager, MemoryCronStore, loadConfig };
