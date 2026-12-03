import 'reflect-metadata';
import {
  DynamicModule,
  Inject,
  Injectable,
  Module,
  OnApplicationShutdown,
  OnModuleInit,
  type MiddlewareConsumer,
  type NestModule,
  type Provider,
  type Type,
} from '@nestjs/common';
import type {
  CronJobDefinition,
  CronStore,
  CronzivoConfig,
} from '@cronzivo/contract';
import {
  CronManager,
  MemoryCronStore,
  autoConnectProduct,
  loadConfig,
  sanitizeText,
  type CronzivoLogger,
} from '@cronzivo/core';
import { createExpressRouter } from '@cronzivo/express';

export interface CronzivoJobOptions {
  id: string;
  name?: string;
  description?: string;
  schedule: string;
  timezone?: string;
  timeoutMs?: number;
  concurrentSafe?: boolean;
  capabilities?: CronJobDefinition['capabilities'];
}

export interface CronzivoModuleOptions {
  config?: Partial<CronzivoConfig> & { env?: NodeJS.ProcessEnv };
  store?: CronStore;
  jobs?: readonly CronJobDefinition[];
  logger?: CronzivoLogger;
  strict?: boolean;
  autoConnect?: boolean;
}

export interface CronzivoModuleAsyncOptions {
  useFactory: (
    ...args: any[]
  ) => Promise<CronzivoModuleOptions> | CronzivoModuleOptions;
  inject?: any[];
  imports?: any[];
}

export const CRONZIVO_OPTIONS = Symbol('CRONZIVO_OPTIONS');
export const CRONZIVO_GATE = Symbol('CRONZIVO_GATE');

const JOBS_METADATA = Symbol('cronzivo:jobs');

type JobMethod = {
  methodName: string | symbol;
  options: CronzivoJobOptions;
};

export function CronzivoJob(options: CronzivoJobOptions): MethodDecorator {
  return (target, propertyKey) => {
    const ctor = target.constructor;
    const jobs = (Reflect.getMetadata(JOBS_METADATA, ctor) ?? []) as JobMethod[];
    jobs.push({ methodName: propertyKey, options });
    Reflect.defineMetadata(JOBS_METADATA, jobs, ctor);
  };
}

export const getRegisteredCronzivoJobs = (ctor: Type<unknown>): JobMethod[] =>
  (Reflect.getMetadata(JOBS_METADATA, ctor) ?? []) as JobMethod[];

export const registerCronzivoJobsFromProvider = (
  provider: object,
  gate: CronzivoGate,
): CronJobDefinition[] => {
  const ctor = provider.constructor as Type<unknown>;
  const registered: CronJobDefinition[] = [];
  for (const { methodName, options } of getRegisteredCronzivoJobs(ctor)) {
    const fn = (provider as any)[methodName];
    if (typeof fn !== 'function') continue;
    const definition: CronJobDefinition = {
      id: options.id,
      name: options.name ?? options.id,
      description: options.description ?? `${options.id} CronZivo job`,
      defaultExpression: options.schedule,
      defaultTimezone: options.timezone ?? 'UTC',
      concurrentSafe: options.concurrentSafe ?? false,
      timeoutMs: options.timeoutMs,
      capabilities: options.capabilities ?? {
        start: true,
        stop: true,
        run: true,
        update_schedule: true,
      },
      handler: async (ctx) => fn.call(provider, ctx),
    };
    gate.manager.addJob(definition);
    registered.push(definition);
  }
  return registered;
};

@Injectable()
export class CronzivoGate implements OnModuleInit, OnApplicationShutdown {
  readonly config: CronzivoConfig;
  readonly manager: CronManager;
  readonly store: CronStore;
  private ready = false;
  private initError: string | null = null;
  private initialized = false;
  private readonly jobs: readonly CronJobDefinition[];
  private readonly logger: CronzivoLogger;
  private readonly strict: boolean;
  private readonly autoConnectEnabled: boolean;
  private readonly env: NodeJS.ProcessEnv;

  constructor(@Inject(CRONZIVO_OPTIONS) options: CronzivoModuleOptions) {
    this.env = options.config?.env ?? process.env;
    this.config = loadConfig({ ...(options.config ?? {}), env: this.env });
    this.store = options.store ?? new MemoryCronStore();
    this.logger = options.logger ?? console;
    this.strict = options.strict ?? false;
    this.autoConnectEnabled = options.autoConnect !== false;
    this.jobs = options.jobs ?? [];
    this.manager = new CronManager({
      config: this.config,
      store: this.store,
      jobs: this.jobs,
      logger: this.logger,
    });
  }

  async onModuleInit(): Promise<void> {
    await this.initialize();
  }

  async initialize(timeoutMs = 10_000): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    if (!this.config.enabled) {
      this.logger.info?.('[CRONZIVO] disabled by CRONZIVO_ENABLED=false');
      return;
    }

    let timer: NodeJS.Timeout | null = null;
    let cancelled = false;
    try {
      await Promise.race([
        this.manager.start(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            cancelled = true;
            reject(new Error(`CronZivo init timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
      if (!cancelled) {
        this.ready = true;
        this.initError = null;
        this.logger.info?.(
          `[CRONZIVO] management ready product=${this.config.productCode} env=${this.config.environment}`,
        );
        if (this.autoConnectEnabled) {
          void autoConnectProduct({
            config: this.config,
            logger: this.logger,
            env: this.env,
          });
        }
      }
    } catch (error) {
      this.ready = false;
      this.initError = sanitizeText(error, 300);
      this.logger.error?.(
        `[CRONZIVO] init failed, legacy fallback active: ${this.initError}`,
      );
      await this.manager.stop().catch(() => undefined);
      if (this.strict) throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.manager.stop().catch(() => undefined);
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  isReady(): boolean {
    return this.ready;
  }

  getInitError(): string | null {
    return this.initError;
  }

  isManaged(jobId: string): boolean {
    return this.ready && this.manager.getJobDefinition(jobId) !== undefined;
  }

  assertNotManaged(jobId: string): void {
    if (!this.isManaged(jobId)) return;
    const error: any = new Error('This cron is managed by CronZivo');
    error.status = 409;
    error.response = {
      success: false,
      error: {
        code: 'MANAGED_BY_CRONZIVO',
        message: 'This cron is managed by CronZivo',
      },
    };
    throw error;
  }

  router() {
    return createExpressRouter({
      manager: this.manager,
      config: this.config,
      logger: this.logger,
    });
  }

  mount(app: {
    use: (...args: any[]) => unknown;
    getHttpAdapter?: () => { getInstance: () => any };
  }): void {
    const router = this.router();
    const prefix = this.config.mgmtPrefix;
    if (typeof app.getHttpAdapter === 'function') {
      const instance = app.getHttpAdapter().getInstance();
      if (instance && typeof instance.use === 'function') {
        instance.use(prefix, router);
        return;
      }
    }
    app.use(prefix, router);
  }
}

@Module({})
export class CronzivoModule implements NestModule {
  static forRoot(options: CronzivoModuleOptions = {}): DynamicModule {
    const optionsProvider: Provider = {
      provide: CRONZIVO_OPTIONS,
      useValue: options,
    };
    const gateProvider: Provider = {
      provide: CronzivoGate,
      useFactory: (opts: CronzivoModuleOptions) => new CronzivoGate(opts),
      inject: [CRONZIVO_OPTIONS],
    };
    return {
      module: CronzivoModule,
      global: true,
      providers: [
        optionsProvider,
        gateProvider,
        { provide: CRONZIVO_GATE, useExisting: CronzivoGate },
      ],
      exports: [CronzivoGate, CRONZIVO_GATE, CRONZIVO_OPTIONS],
    };
  }

  static forRootAsync(options: CronzivoModuleAsyncOptions): DynamicModule {
    const optionsProvider: Provider = {
      provide: CRONZIVO_OPTIONS,
      useFactory: options.useFactory,
      inject: options.inject ?? [],
    };
    const gateProvider: Provider = {
      provide: CronzivoGate,
      useFactory: (opts: CronzivoModuleOptions) => new CronzivoGate(opts),
      inject: [CRONZIVO_OPTIONS],
    };
    return {
      module: CronzivoModule,
      global: true,
      imports: options.imports ?? [],
      providers: [
        optionsProvider,
        gateProvider,
        { provide: CRONZIVO_GATE, useExisting: CronzivoGate },
      ],
      exports: [CronzivoGate, CRONZIVO_GATE, CRONZIVO_OPTIONS],
    };
  }

  configure(_consumer: MiddlewareConsumer): void {
    // Management router is mounted explicitly via CronzivoGate.mount(app)
    // before Nest body parsers, per CronZivo contract.
  }
}

export const createCronzivoNestModule = CronzivoModule.forRoot;
