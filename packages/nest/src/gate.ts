import {
  Inject,
  Injectable,
  OnApplicationShutdown,
  OnModuleInit,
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
import { CRONZIVO_OPTIONS, type CronzivoModuleOptions } from './types';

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

