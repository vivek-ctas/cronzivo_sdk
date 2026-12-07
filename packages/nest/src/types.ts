import type {
  CronJobDefinition,
  CronStore,
  CronzivoConfig,
} from '@cronzivo/contract';
import type { CronzivoLogger } from '@cronzivo/core';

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

