import { AsyncLocalStorage } from 'node:async_hooks';
import { format } from 'node:util';
import type { LogLevel } from '@cronzivo/contract';

type ConsoleSink = (level: LogLevel, message: string) => void;

const als = new AsyncLocalStorage<ConsoleSink>();

let refCount = 0;
let originals: {
  log: typeof console.log;
  info: typeof console.info;
  warn: typeof console.warn;
  error: typeof console.error;
  debug: typeof console.debug;
} | null = null;

const forward = (
  level: LogLevel,
  original: (...args: unknown[]) => void,
  args: unknown[],
): void => {
  original.apply(console, args);
  const sink = als.getStore();
  if (!sink) return;
  try {
    sink(level, format(...args));
  } catch {
    // Console capture must never throw back into user code.
  }
};

export const acquireConsoleCapture = (): void => {
  refCount += 1;
  if (originals) return;
  originals = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  console.log = (...args: unknown[]) => forward('INFO', originals!.log, args);
  console.info = (...args: unknown[]) => forward('INFO', originals!.info, args);
  console.warn = (...args: unknown[]) => forward('WARN', originals!.warn, args);
  console.error = (...args: unknown[]) =>
    forward('ERROR', originals!.error, args);
  console.debug = (...args: unknown[]) =>
    forward('INFO', originals!.debug, args);
};

export const releaseConsoleCapture = (): void => {
  if (refCount > 0) refCount -= 1;
  if (refCount > 0 || !originals) return;
  console.log = originals.log;
  console.info = originals.info;
  console.warn = originals.warn;
  console.error = originals.error;
  console.debug = originals.debug;
  originals = null;
};

export const runWithConsoleCapture = <T>(
  enabled: boolean,
  sink: ConsoleSink,
  fn: () => Promise<T>,
): Promise<T> => {
  if (!enabled) return fn();
  return als.run(sink, fn);
};

