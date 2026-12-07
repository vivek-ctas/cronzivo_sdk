import 'reflect-metadata';
import type { Type } from '@nestjs/common';
import type { CronJobDefinition } from '@cronzivo/contract';
import type { CronzivoGate } from './gate';
import type { CronzivoJobOptions } from './types';

const JOBS_METADATA = Symbol('cronzivo:jobs');

export type JobMethod = {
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

