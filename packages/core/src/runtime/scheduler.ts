import { nextRunDate } from '../cron/cron';

const MAX_TIMEOUT_MS = 2_147_483_647;

interface Registration {
  id: string;
  expression: string;
  timezone: string;
  nextRun: Date | null;
  timer: NodeJS.Timeout | null;
  running: boolean;
}

export interface SchedulerLogger {
  error(message: string): void;
}

/**
 * One timer per job, re-armed after each run from the current wall clock.
 * This intentionally does not catch up missed runs in a burst.
 */
export class CronSchedulerAdapter {
  private readonly registrations = new Map<string, Registration>();
  private readonly onError: (message: string) => void;

  constructor(onError?: (message: string) => void) {
    this.onError = onError ?? (() => undefined);
  }

  register(
    id: string,
    expression: string,
    timezone: string,
    runner: () => Promise<void>,
  ): void {
    this.unregister(id);
    const registration: Registration = {
      id,
      expression,
      timezone,
      nextRun: nextRunDate(expression, timezone),
      timer: null,
      running: false,
    };
    this.registrations.set(id, registration);
    this.arm(registration, runner);
  }

  unregister(id: string): void {
    const registration = this.registrations.get(id);
    if (registration?.timer) clearTimeout(registration.timer);
    this.registrations.delete(id);
  }

  getRegistration(
    id: string,
  ): { id: string; expression: string; timezone: string; nextRun: Date | null } | null {
    const registration = this.registrations.get(id);
    if (!registration) return null;
    return {
      id: registration.id,
      expression: registration.expression,
      timezone: registration.timezone,
      nextRun: nextRunDate(registration.expression, registration.timezone),
    };
  }

  registeredIds(): string[] {
    return [...this.registrations.keys()];
  }

  stopAll(): void {
    for (const id of this.registeredIds()) this.unregister(id);
  }

  private arm(
    registration: Registration,
    runner: () => Promise<void>,
  ): void {
    if (!this.registrations.has(registration.id)) return;
    const next = nextRunDate(registration.expression, registration.timezone);
    registration.nextRun = next;
    if (!next) return;
    const delay = Math.max(0, next.getTime() - Date.now());
    const wait = Math.min(delay, MAX_TIMEOUT_MS);
    registration.timer = setTimeout(() => {
      if (wait < delay) {
        this.arm(registration, runner);
        return;
      }
      void this.fire(registration, runner);
    }, wait);
    registration.timer.unref();
  }

  private async fire(
    registration: Registration,
    runner: () => Promise<void>,
  ): Promise<void> {
    if (!this.registrations.has(registration.id)) return;
    registration.running = true;
    try {
      await runner();
    } catch (error) {
      this.onError(
        `[CRONZIVO] scheduler runner failed for ${registration.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      registration.running = false;
      this.arm(registration, runner);
    }
  }
}
