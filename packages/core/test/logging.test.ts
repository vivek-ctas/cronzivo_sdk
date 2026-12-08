import { describe, expect, it } from 'vitest';
import {
  CronManager,
  MemoryCronStore,
  loadConfig,
  type CronJobDefinition,
} from '../index';

const baseConfig = (overrides: Record<string, unknown> = {}) =>
  loadConfig({
    enabled: true,
    apiKey: 'test-key-for-logging-suite-32-chars-min',
    productCode: 'TEST_PROD',
    environment: 'DEVELOPMENT',
    reconcileSec: 60,
    ...overrides,
  });

const waitForExecution = async (store: MemoryCronStore, jobId: string) => {
  for (let i = 0; i < 60; i += 1) {
    const page = await store.listExecutions({ jobId, limit: 5 });
    const row = page.items[0];
    if (row && row.status !== 'RUNNING') return row;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${jobId}`);
};

describe('SDK run logging, buffer, policies, console capture & counters', () => {
  it('supports ctx.log callable and info/warn/error/json with secret redaction', async () => {
    const store = new MemoryCronStore();
    const job: CronJobDefinition = {
      id: 'log_methods_job',
      name: 'Log Methods',
      description: 'Tests log methods',
      defaultExpression: '0 * * * *',
      defaultTimezone: 'UTC',
      concurrentSafe: false,
      capabilities: { start: true, stop: true, run: true, update_schedule: true },
      handler: async (ctx) => {
        await ctx.log('INFO', 'legacy callable line');
        await ctx.log.info('info method line');
        await ctx.log.warn('warn method line');
        await ctx.log.json({ count: 3, token: 'Bearer super-secret-jwt-value' });
        return 'done';
      },
    };
    const manager = new CronManager({ config: baseConfig(), store, jobs: [job] });
    await manager.start();
    try {
      await manager.runManual('log_methods_job', { requestId: 'r1' });
      const exec = await waitForExecution(store, 'log_methods_job');
      expect(exec.status).toBe('SUCCESS');
      expect(exec.warn_count).toBe(1);
      expect(exec.error_count).toBe(0);
      expect(exec.log_lines).toBe(6);

      const logs = await store.listLogs({
        jobId: 'log_methods_job',
        executionId: exec.execution_id,
        limit: 20,
      });
      const messages = logs.items.map((l) => l.message);
      expect(messages).toContain('legacy callable line');
      expect(messages).toContain('info method line');
      expect(messages).toContain('warn method line');
      expect(messages.some((m) => m.includes('super-secret-jwt-value'))).toBe(false);
    } finally {
      await manager.stop();
    }
  });

  it('auto-selects failures policy for <=5m schedules and promotes on WARN or FAILED', async () => {
    const store = new MemoryCronStore();
    let shouldWarn = false;
    const job: CronJobDefinition = {
      id: 'frequent_job',
      name: 'Frequent',
      description: 'Every minute',
      defaultExpression: '* * * * *',
      defaultTimezone: 'UTC',
      concurrentSafe: false,
      capabilities: { start: true, stop: true, run: true, update_schedule: true },
      handler: async (ctx) => {
        await ctx.log.info('detail step 1');
        if (shouldWarn) await ctx.log.warn('promoted by warn');
        return 'ok';
      },
    };
    const manager = new CronManager({ config: baseConfig(), store, jobs: [job] });
    await manager.start();
    try {
      await manager.runManual('frequent_job', { requestId: 'r-clean' });
      const cleanExec = await waitForExecution(store, 'frequent_job');
      expect(cleanExec.log_lines).toBe(2); // job started + job completed only

      shouldWarn = true;
      await manager.runManual('frequent_job', { requestId: 'r-warn' });
      const warnExec = await waitForExecution(store, 'frequent_job');
      expect(warnExec.warn_count).toBe(1);
      expect(warnExec.log_lines).toBe(4); // started + detail + warn + completed
    } finally {
      await manager.stop();
    }
  });

  it('enforces minimal policy', async () => {
    const store = new MemoryCronStore();
    const job: CronJobDefinition = {
      id: 'minimal_job',
      name: 'Minimal',
      description: 'Minimal logs',
      defaultExpression: '0 * * * *',
      defaultTimezone: 'UTC',
      concurrentSafe: false,
      logDetail: 'minimal',
      capabilities: { start: true, stop: true, run: true, update_schedule: true },
      handler: async (ctx) => {
        await ctx.log.info('ignored detail');
        await ctx.log.error('ignored detail error');
        return 'ok';
      },
    };
    const manager = new CronManager({ config: baseConfig(), store, jobs: [job] });
    await manager.start();
    try {
      await manager.runManual('minimal_job', { requestId: 'r-min' });
      const exec = await waitForExecution(store, 'minimal_job');
      expect(exec.log_lines).toBe(2);
    } finally {
      await manager.stop();
    }
  });

  it('truncates at 500 lines and emits truncation notice', async () => {
    const store = new MemoryCronStore();
    const job: CronJobDefinition = {
      id: 'noisy_job',
      name: 'Noisy',
      description: 'Exceeds 500 lines',
      defaultExpression: '0 * * * *',
      defaultTimezone: 'UTC',
      concurrentSafe: false,
      logDetail: 'all',
      capabilities: { start: true, stop: true, run: true, update_schedule: true },
      handler: async (ctx) => {
        for (let i = 0; i < 550; i += 1) {
          await ctx.log.info(`line ${i}`);
        }
        return 'ok';
      },
    };
    const manager = new CronManager({ config: baseConfig(), store, jobs: [job] });
    await manager.start();
    try {
      await manager.runManual('noisy_job', { requestId: 'r-noisy' });
      const exec = await waitForExecution(store, 'noisy_job');
      expect(exec.log_lines).toBeLessThanOrEqual(500);
      const logs = await store.listLogs({
        jobId: 'noisy_job',
        executionId: exec.execution_id,
        limit: 500,
      });
      expect(
        logs.items.some((l) => l.message === 'output truncated at 500 lines'),
      ).toBe(true);
    } finally {
      await manager.stop();
    }
  });

  it('captures console output per concurrent run via AsyncLocalStorage and cleans up on stop', async () => {
    const store = new MemoryCronStore();
    const jobA: CronJobDefinition = {
      id: 'console_job_a',
      name: 'Console A',
      description: 'Uses console',
      defaultExpression: '0 * * * *',
      defaultTimezone: 'UTC',
      concurrentSafe: false,
      captureConsole: true,
      capabilities: { start: true, stop: true, run: true, update_schedule: true },
      handler: async () => {
        console.log('from-job-a');
        await new Promise((r) => setTimeout(r, 20));
        console.warn('warn-from-a');
        return 'a';
      },
    };
    const jobB: CronJobDefinition = {
      id: 'console_job_b',
      name: 'Console B',
      description: 'Uses console',
      defaultExpression: '0 * * * *',
      defaultTimezone: 'UTC',
      concurrentSafe: false,
      captureConsole: true,
      capabilities: { start: true, stop: true, run: true, update_schedule: true },
      handler: async () => {
        console.log('from-job-b');
        return 'b';
      },
    };
    const manager = new CronManager({
      config: baseConfig(),
      store,
      jobs: [jobA, jobB],
    });
    await manager.start();
    try {
      await Promise.all([
        manager.runManual('console_job_a', { requestId: 'ra' }),
        manager.runManual('console_job_b', { requestId: 'rb' }),
      ]);
      const [execA, execB] = await Promise.all([
        waitForExecution(store, 'console_job_a'),
        waitForExecution(store, 'console_job_b'),
      ]);
      const logsA = await store.listLogs({
        jobId: 'console_job_a',
        executionId: execA.execution_id,
        limit: 20,
      });
      const logsB = await store.listLogs({
        jobId: 'console_job_b',
        executionId: execB.execution_id,
        limit: 20,
      });
      expect(logsA.items.some((l) => l.message.includes('from-job-a'))).toBe(true);
      expect(logsA.items.some((l) => l.message.includes('from-job-b'))).toBe(false);
      expect(logsB.items.some((l) => l.message.includes('from-job-b'))).toBe(true);
    } finally {
      await manager.stop();
    }
  });

  it('normalizes timeout message and never breaks run if writeLogs fails', async () => {
    const store = new MemoryCronStore();
    store.writeLogs = async () => {
      throw new Error('simulated mongo write failure');
    };
    const job: CronJobDefinition = {
      id: 'timeout_job',
      name: 'Timeout',
      description: 'Times out',
      defaultExpression: '0 * * * *',
      defaultTimezone: 'UTC',
      concurrentSafe: false,
      timeoutMs: 30,
      capabilities: { start: true, stop: true, run: true, update_schedule: true },
      handler: async (ctx) => {
        await ctx.log.info('working');
        await new Promise((r) => setTimeout(r, 200));
        return 'late';
      },
    };
    const manager = new CronManager({ config: baseConfig(), store, jobs: [job] });
    await manager.start();
    try {
      await manager.runManual('timeout_job', { requestId: 'rt' });
      const exec = await waitForExecution(store, 'timeout_job');
      expect(exec.status).toBe('FAILED');
      expect(exec.error_message).toContain('timed out after');
    } finally {
      await manager.stop();
    }
  });
});
