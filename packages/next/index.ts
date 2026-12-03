import {
  createManagementHandler,
  type CronzivoLogger,
} from '@cronzivo/core';
import type {
  CronzivoConfig,
  CronJobDefinition,
  CronStore,
  ManagementRequest,
} from '@cronzivo/contract';
import { CronManager, loadConfig, MemoryCronStore } from '@cronzivo/core';

export interface NextCronzivoOptions {
  config?: Partial<CronzivoConfig> & { env?: NodeJS.ProcessEnv };
  store?: CronStore;
  jobs?: readonly CronJobDefinition[];
  logger?: CronzivoLogger;
}

export interface NextCronzivo {
  config: CronzivoConfig;
  manager: CronManager;
  store: CronStore;
  job(definition: CronJobDefinition): NextCronzivo;
  handler(): (request: Request) => Promise<Response>;
  tick(now?: Date): Promise<number>;
  start(): Promise<NextCronzivo>;
  stop(): Promise<void>;
}

const toWebHeaders = (headers: Headers): Record<string, string | undefined> => {
  const record: Record<string, string | undefined> = {};
  headers.forEach((value, key) => {
    record[key.toLowerCase()] = value;
  });
  return record;
};

export const createNextCronzivo = (
  options: NextCronzivoOptions = {},
): NextCronzivo => {
  const config = loadConfig({
    ...(options.config ?? {}),
    env: options.config?.env ?? process.env,
  });
  const store = options.store ?? new MemoryCronStore();
  const manager = new CronManager({
    config,
    store,
    jobs: options.jobs ?? [],
    logger: options.logger,
  });
  const handler = createManagementHandler({
    manager,
    config,
    logger: options.logger,
  });

  const instance: NextCronzivo = {
    config,
    manager,
    store,
    job(definition) {
      manager.addJob(definition);
      return instance;
    },
    handler() {
      return async (request: Request): Promise<Response> => {
        const url = new URL(request.url);
        let body: unknown;
        if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase())) {
          const text = await request.text();
          if (text) {
            try {
              body = JSON.parse(text);
            } catch {
              body = text;
            }
          }
        }
        const req: ManagementRequest = {
          method: request.method,
          path: url.pathname.startsWith(config.mgmtPrefix)
            ? url.pathname.slice(config.mgmtPrefix.length) || '/'
            : url.pathname,
          query: url.searchParams,
          headers: toWebHeaders(request.headers),
          body,
        };
        const res = await handler(req);
        if (res.body === undefined) {
          return new Response(null, { status: res.status, headers: res.headers });
        }
        return new Response(JSON.stringify(res.body), {
          status: res.status,
          headers: { 'Content-Type': 'application/json', ...res.headers },
        });
      };
    },
    async tick(now?: Date) {
      await manager.start();
      return manager.tick(now);
    },
    async start() {
      await manager.start();
      return instance;
    },
    stop() {
      return manager.stop();
    },
  };

  return instance;
};

export { CronManager, MemoryCronStore, loadConfig };
