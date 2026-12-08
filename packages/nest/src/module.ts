import 'reflect-metadata';
import {
  DynamicModule,
  Module,
  type MiddlewareConsumer,
  type NestModule,
  type Provider,
} from '@nestjs/common';
import { CronzivoGate } from './gate';
import {
  CRONZIVO_GATE,
  CRONZIVO_OPTIONS,
  type CronzivoModuleAsyncOptions,
  type CronzivoModuleOptions,
} from './types';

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

