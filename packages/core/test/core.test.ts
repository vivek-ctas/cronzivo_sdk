import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TEST_KEY_K1,
  TEST_KEY_K2,
  type CronJobDefinition,
  type CronzivoConfig,
  type ManagementRequest,
} from '@cronzivo/contract';
import {
  CronManager,
  MemoryCronStore,
  createManagementHandler,
  loadConfig,
  mintManagementToken,
  assertValidSchedule,
  normalizeCronExpression,
  normalizeTimezone,
} from '../index';

const baseConfig = (patch: Partial<CronzivoConfig> = {}): CronzivoConfig => ({
  ...loadConfig({
    env: {},
    enabled: true,
    apiKey: TEST_KEY_K1,
    apiKeySecondary: TEST_KEY_K2,
    productCode: 'DEMO_PRODUCT',
    environment: 'DEVELOPMENT',
    allowedOrigins: ['https://panel.test'],
    mgmtPrefix: '/internal/cron',
  }),
  ...patch,
});

const job = (
  id: string,
  handler: CronJobDefinition['handler'],
  patch: Partial<CronJobDefinition> = {},
): CronJobDefinition => ({
  id,
  name: id,
  description: `${id} description`,
  defaultExpression: '0 0 1 1 *',
  defaultTimezone: 'UTC',
  concurrentSafe: false,
  capabilities: { start: true, stop: true, run: true, update_schedule: true },
  handler,
  ...patch,
});

const audit = () => ({
  requestId: 'req-test',
  ip: '127.0.0.1',
  tokenJti: 'jti-test',
  userAgent: 'vitest',
  source: 'cronzivo-panel',
});

const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
};

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

let managers: CronManager[] = [];
const managerFor = (config: CronzivoConfig, jobs: CronJobDefinition[]) => {
  const store = new MemoryCronStore();
  const manager = new CronManager({ config, store, jobs });
  managers.push(manager);
  return { manager, store };
};

afterEach(async () => {
  for (const manager of managers) await manager.stop().catch(() => undefined);
  managers = [];
});

describe('cron validation', () => {
  it('normalizes macros, validates timezones and requires five fields', () => {
    expect(normalizeCronExpression('@hourly')).toBe('0 * * * *');
    expect(normalizeCronExpression('  */5  *  * * * ')).toBe('*/5 * * * *');
    expect(() => normalizeCronExpression('* * * *')).toThrow(
      'Cron expression must have 5 fields',
    );
    expect(() => normalizeCronExpression('@reboot')).toThrow('Invalid cron');
    expect(normalizeTimezone('Asia/Calcutta')).toBe('Asia/Kolkata');
    expect(() => normalizeTimezone('Not/AZone')).toThrow('Invalid timezone');
    expect(assertValidSchedule('@daily', 'UTC')).toEqual({
      expression: '0 0 * * *',
      timezone: 'UTC',
    });
  });
});

describe('manager lifecycle and commands', () => {
  it('lists seeded jobs, starts/stops and exposes health', async () => {
    const { manager } = managerFor(baseConfig(), [
      job('alpha_job', () => 'ok'),
      job('beta_job', () => 'ok'),
    ]);
    await manager.start();

    const list = await manager.listJobs();
    expect(list.total).toBe(2);
    expect(list.items.map((entry) => entry.id)).toEqual([
      'alpha_job',
      'beta_job',
    ]);
    expect(list.items[0]?.scheduling).toBe('ACTIVE');
    expect(list.items[0]?.schedule.source).toBe('default');

    const stopped = await manager.stopJob('alpha_job', audit());
    expect(stopped).toMatchObject({
      id: 'alpha_job',
      scheduling: 'STOPPED',
      changed: true,
    });
    expect((await manager.getJob('alpha_job')).scheduling).toBe('STOPPED');

    const started = await manager.startJob('alpha_job', audit());
    expect(started).toMatchObject({
      id: 'alpha_job',
      scheduling: 'ACTIVE',
      changed: true,
    });

    const health = manager.health();
    expect(health.status).toBe('ok');
    expect(health.scheduler).toBe('running');
    expect(health.jobs_total).toBe(2);
    expect(health.key_slots.secondary_configured).toBe(true);

    const capabilities = manager.capabilities();
    expect(capabilities.api_version).toBe('v1');
    expect(capabilities.capabilities.bulk).toBe(true);
    expect(capabilities.capabilities.cancel_running).toBe(false);
  });

  it('initialises the store lazily for management reads and audits', async () => {
    const calls = [
      (manager: CronManager) => manager.listJobs(),
      (manager: CronManager) => manager.getJob('lazy_job'),
      (manager: CronManager) =>
        manager.executions('lazy_job', { limit: 5 }),
      (manager: CronManager) => manager.logs('lazy_job', { limit: 5 }),
      (manager: CronManager) => manager.audit('lazy_job', { limit: 5 }),
      (manager: CronManager) => manager.globalAudit({ limit: 5 }),
      (manager: CronManager) => manager.seedSchedules(),
    ];

    for (const call of calls) {
      const store = new MemoryCronStore();
      const init = vi.spyOn(store, 'init');
      const manager = new CronManager({
        config: baseConfig(),
        store,
        jobs: [job('lazy_job', () => 'ok')],
      });
      managers.push(manager);

      await call(manager);

      expect(init).toHaveBeenCalledTimes(1);
    }
  });

  it('is fail-open when CRONZIVO_ENABLED is false', async () => {
    const { manager } = managerFor(baseConfig({ enabled: false }), [
      job('disabled_job', () => 'ok'),
    ]);
    await manager.start();
    expect(manager.isDisabled()).toBe(true);
    expect(manager.debugState().scheduler).toEqual([]);
    expect(await manager.tick()).toBe(0);
    expect(manager.health().scheduler).toBe('stopped');
  });

  it('updates schedules, supports dry-run and rejects stale versions', async () => {
    const { manager } = managerFor(baseConfig(), [job('schedule_job', () => 1)]);
    await manager.start();

    const preview = await manager.updateSchedule(
      'schedule_job',
      {
        expression: '@daily',
        timezone: 'Asia/Kolkata',
        dryRun: true,
      },
      audit(),
    );
    expect(preview).toMatchObject({
      valid: true,
      normalized_expression: '0 0 * * *',
      timezone: 'Asia/Kolkata',
    });
    expect(
      (preview as { next_runs: string[] }).next_runs,
    ).toHaveLength(5);
    expect((await manager.getJob('schedule_job')).schedule.version).toBe(1);

    const updated = await manager.updateSchedule(
      'schedule_job',
      {
        expression: '*/5 * * * *',
        timezone: 'UTC',
        expectedVersion: 1,
        dryRun: false,
      },
      audit(),
    );
    expect(updated).toMatchObject({
      id: 'schedule_job',
      schedule: {
        expression: '*/5 * * * *',
        timezone: 'UTC',
        source: 'custom',
        version: 2,
      },
    });

    await expect(
      manager.updateSchedule(
        'schedule_job',
        {
          expression: '*/10 * * * *',
          timezone: 'UTC',
          expectedVersion: 1,
          dryRun: false,
        },
        audit(),
      ),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT', statusCode: 409 });

    await expect(
      manager.updateSchedule(
        'schedule_job',
        { expression: '* * *', timezone: 'UTC', dryRun: false },
        audit(),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_CRON', statusCode: 400 });

    const reset = await manager.resetSchedule('schedule_job', audit());
    expect(reset.schedule).toMatchObject({
      expression: '0 0 1 1 *',
      timezone: 'UTC',
      source: 'default',
      version: 3,
    });
  });

  it('records manual executions, logs, redaction and audit rows', async () => {
    const token =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJjcm9ueml2byJ9.signature';
    const { manager } = managerFor(baseConfig(), [
      job('logging_job', async (ctx) => {
        await ctx.log('INFO', `received Bearer ${token}`, { attempt: 1 });
        return { processed: 2 };
      }),
    ]);

    const accepted = await manager.runManual('logging_job', audit());
    expect(accepted.status).toBe('RUNNING');
    expect(accepted.job_id).toBe('logging_job');

    await waitFor(async () => {
      const page = await manager.executions('logging_job', { limit: 5 });
      return page.items.some((entry) => entry.status === 'SUCCESS');
    });

    const executions = await manager.executions('logging_job', { limit: 5 });
    const execution = executions.items.find(
      (entry) => entry.execution_id === accepted.execution_id,
    );
    expect(execution).toMatchObject({
      trigger: 'MANUAL',
      triggered_by: 'cronzivo-panel',
      status: 'SUCCESS',
      summary: '{"processed":2}',
    });

    const logs = await manager.logs('logging_job', { limit: 20 });
    expect(logs.items).toHaveLength(3);
    expect(logs.items[0]?.message).toBe('job completed');
    expect(logs.items[1]?.message).toBe('received Bearer [redacted]');
    expect(logs.items[1]?.data).toEqual({ attempt: 1 });
    expect(logs.items[2]?.message).toBe('job started');

    const audits = await manager.audit('logging_job', { limit: 10 });
    expect(audits.items[0]).toMatchObject({
      job_id: 'logging_job',
      command: 'RUN',
      outcome: 'SUCCESS',
      request_id: 'req-test',
      actor: {
        source: 'cronzivo-panel',
        token_jti: 'jti-test',
        ip: '127.0.0.1',
        user_agent: 'vitest',
      },
    });
  });

  it('prevents overlapping manual runs but allows a later run', async () => {
    const gate = deferred();
    const { manager } = managerFor(baseConfig(), [
      job('exclusive_job', async () => {
        await gate.promise;
        return 'done';
      }),
    ]);

    const first = await manager.runManual('exclusive_job', audit());
    await waitFor(async () => {
      const status = await manager.getStatus('exclusive_job');
      return status.execution === 'RUNNING';
    });

    await expect(
      manager.runManual('exclusive_job', audit()),
    ).rejects.toMatchObject({ code: 'JOB_ALREADY_RUNNING', statusCode: 409 });

    gate.resolve();
    await waitFor(async () => {
      const status = await manager.getStatus('exclusive_job');
      return status.execution === 'IDLE';
    });

    const second = await manager.runManual('exclusive_job', audit());
    expect(second.execution_id).not.toBe(first.execution_id);
    await waitFor(async () => {
      const status = await manager.getStatus('exclusive_job');
      return status.execution === 'IDLE';
    });
  });

  it('queues accepted bulk runs FIFO and drains them', async () => {
    const gates = new Map<string, ReturnType<typeof deferred>>();
    const started: string[] = [];
    const { manager } = managerFor(baseConfig({ bulkRunConcurrency: 1 }), [
      job('first_job', async () => {
        started.push('first_job');
        await gates.get('first_job')!.promise;
        return 'first';
      }),
      job('second_job', async () => {
        started.push('second_job');
        await gates.get('second_job')!.promise;
        return 'second';
      }),
    ]);
    gates.set('first_job', deferred());
    gates.set('second_job', deferred());

    const result = await manager.bulkRun({
      jobIds: ['first_job', 'second_job'],
      audit: audit(),
    });

    expect(result.summary).toEqual({
      total: 2,
      succeeded: 2,
      failed: 0,
      skipped: 0,
      queued: 1,
    });
    expect(result.results).toEqual([
      expect.objectContaining({
        job_id: 'first_job',
        ok: true,
        status: 'RUNNING',
      }),
      expect.objectContaining({
        job_id: 'second_job',
        ok: true,
        status: 'QUEUED',
      }),
    ]);

    await waitFor(async () => started.includes('first_job'));
    expect((await manager.getStatus('second_job')).queued).toBe(true);

    const second = await manager.bulkRun({
      jobIds: ['second_job'],
      audit: audit(),
    });
    expect(second.results[0]).toMatchObject({
      ok: false,
      code: 'JOB_ALREADY_RUNNING',
    });

    gates.get('first_job')!.resolve();
    await waitFor(async () => started.includes('second_job'));
    gates.get('second_job')!.resolve();
    await waitFor(async () => {
      const status = await manager.getStatus('second_job');
      return status.execution === 'IDLE' && status.queued === false;
    });

    const firstExecutions = await manager.executions('first_job', { limit: 5 });
    const secondExecutions = await manager.executions('second_job', {
      limit: 5,
    });
    expect(firstExecutions.items[0]?.trigger).toBe('MANUAL');
    expect(secondExecutions.items[0]?.trigger).toBe('MANUAL');
    expect(secondExecutions.items[0]?.status).toBe('SUCCESS');
  });

  it('rejects invalid bulk payloads and confirmation', async () => {
    const { manager } = managerFor(baseConfig(), [job('bulk_job', () => 1)]);
    await expect(
      manager.bulkRun({ jobIds: 'bulk_job', audit: audit() }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      manager.bulkRun({ jobIds: [], audit: audit() }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      manager.bulkRun({ jobIds: [1], audit: audit() }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('captures handler failures without crashing', async () => {
    const { manager } = managerFor(baseConfig(), [
      job('failing_job', () => {
        throw new Error('boom');
      }),
    ]);
    const accepted = await manager.runManual('failing_job', audit());
    await waitFor(async () => {
      const page = await manager.executions('failing_job', { limit: 5 });
      return page.items.some((entry) => entry.status === 'FAILED');
    });
    const page = await manager.executions('failing_job', { limit: 5 });
    const failed = page.items.find(
      (entry) => entry.execution_id === accepted.execution_id,
    );
    expect(failed).toMatchObject({
      status: 'FAILED',
      error_message: 'boom',
      error: { message: 'boom' },
    });
  });

  it('times out handlers that exceed their budget', async () => {
    const { manager } = managerFor(baseConfig(), [
      job('slow_job', () => new Promise(() => undefined), { timeoutMs: 25 }),
    ]);
    const accepted = await manager.runManual('slow_job', audit());
    await waitFor(async () => {
      const page = await manager.executions('slow_job', { limit: 5 });
      return page.items.some((entry) => entry.status === 'FAILED');
    });
    const page = await manager.executions('slow_job', { limit: 5 });
    const failed = page.items.find(
      (entry) => entry.execution_id === accepted.execution_id,
    );
    expect(failed?.error_message).toContain('timed out');
  });
});

describe('framework-neutral HTTP handler', () => {
  const config = baseConfig();
  const token = mintManagementToken({
    globalKey: TEST_KEY_K1,
    aud: 'DEMO_PRODUCT|DEVELOPMENT',
  }).token;

  const request = (
    path: string,
    options: Partial<ManagementRequest> = {},
  ): ManagementRequest => ({
    method: 'GET',
    path,
    query: new URLSearchParams(),
    headers: {
      authorization: `Bearer ${token}`,
      'x-request-id': 'req-1',
    },
    ip: '127.0.0.1',
    body: undefined,
    ...options,
  });

  const handlerFor = () => {
    const { manager } = managerFor(config, [
      job('http_job', () => 'http-ok'),
      job('locked_job', () => 1, {
        capabilities: { start: true, stop: true, run: false, update_schedule: false },
      }),
    ]);
    return { handler: createManagementHandler({ manager, config }), manager };
  };

  it('enforces bearer auth and request ids', async () => {
    const { handler, manager } = handlerFor();
    await manager.start();
    const missing = await handler(
      request('/health', { headers: { 'x-request-id': 'abc' } }),
    );
    expect(missing.status).toBe(401);
    expect(missing.headers['X-Request-Id']).toBe('abc');
    expect(missing.body).toMatchObject({
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
      request_id: 'abc',
    });

    const ok = await handler(request('/health'));
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      success: true,
      request_id: 'req-1',
      data: { status: 'ok', jobs_total: 2 },
    });
  });

  it('serves discovery endpoints and envelopes', async () => {
    const { handler } = handlerFor();
    const capabilities = await handler(request('/capabilities'));
    expect(capabilities.status).toBe(200);
    expect(capabilities.body).toMatchObject({
      success: true,
      data: { api_version: 'v1' },
    });

    const jobs = await handler(request('/jobs'));
    expect(jobs.status).toBe(200);
    expect(jobs.body).toMatchObject({ success: true, data: { total: 2 } });

    const jobResponse = await handler(request('/jobs/http_job'));
    expect(jobResponse.status).toBe(200);
    expect(jobResponse.body).toMatchObject({
      success: true,
      data: { id: 'http_job', scheduling: 'ACTIVE' },
    });

    const notFound = await handler(request('/no/such/route'));
    expect(notFound.status).toBe(404);
    expect(notFound.body).toMatchObject({
      success: false,
      error: { code: 'JOB_NOT_FOUND' },
    });
  });

  it('validates job ids, body shape and capabilities', async () => {
    const { handler } = handlerFor();
    const badId = await handler(request('/jobs/AB/status'));
    expect(badId.status).toBe(400);
    expect(badId.body).toMatchObject({
      error: { code: 'VALIDATION_ERROR' },
    });

    const unknown = await handler(request('/jobs/unknown_job/status'));
    expect(unknown.status).toBe(404);

    const extra = await handler(
      request('/jobs/http_job/start', {
        method: 'POST',
        body: { unexpected: true },
      }),
    );
    expect(extra.status).toBe(400);

    const notRunnable = await handler(
      request('/jobs/locked_job/run', { method: 'POST', body: {} }),
    );
    expect(notRunnable.status).toBe(422);
    expect(notRunnable.body).toMatchObject({
      error: { code: 'JOB_NOT_RUNNABLE' },
    });

    const cancel = await handler(
      request('/jobs/http_job/cancel', { method: 'POST', body: {} }),
    );
    expect(cancel.status).toBe(501);
    expect(cancel.body).toMatchObject({
      error: { code: 'CAPABILITY_NOT_SUPPORTED' },
    });
  });

  it('accepts runs, dry-runs schedules and validates bulk confirmation', async () => {
    const { handler } = handlerFor();
    const run = await handler(
      request('/jobs/http_job/run', { method: 'POST', body: {} }),
    );
    expect(run.status).toBe(202);
    expect(run.body).toMatchObject({
      success: true,
      data: { job_id: 'http_job', status: 'RUNNING' },
    });

    const preview = await handler(
      request('/jobs/http_job/schedule', {
        method: 'PATCH',
        body: { expression: '@daily', timezone: 'UTC', dry_run: true },
      }),
    );
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      data: { valid: true, normalized_expression: '0 0 * * *' },
    });

    const invalid = await handler(
      request('/jobs/http_job/schedule', {
        method: 'PATCH',
        body: { expression: 'nope', timezone: 'UTC' },
      }),
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({
      error: { code: 'INVALID_CRON' },
    });

    const bulk = await handler(
      request('/bulk/start', {
        method: 'POST',
        body: { job_ids: ['http_job'] },
      }),
    );
    expect(bulk.status).toBe(400);
    expect(bulk.body).toMatchObject({
      error: { code: 'CONFIRMATION_REQUIRED' },
    });

    const bulkOk = await handler(
      request('/bulk/run', {
        method: 'POST',
        body: { confirm: true, job_ids: ['http_job'] },
      }),
    );
    expect(bulkOk.status).toBe(202);
    expect(bulkOk.body).toMatchObject({
      data: {
        summary: { total: 1, succeeded: 1, failed: 0 },
      },
    });
  });

  it('handles CORS preflight, large payloads and rate limits', async () => {
    const { handler } = handlerFor();
    const preflight = await handler(
      request('/health', {
        method: 'OPTIONS',
        headers: { origin: 'https://panel.test' },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers['Access-Control-Allow-Origin']).toBe(
      'https://panel.test',
    );

    const denied = await handler(
      request('/health', {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.test' },
      }),
    );
    expect(denied.status).toBe(403);

    const huge = await handler(
      request('/jobs/http_job/start', {
        method: 'POST',
        body: { payload: 'x'.repeat(11 * 1024) },
      }),
    );
    expect(huge.status).toBe(413);
    expect(huge.body).toMatchObject({
      error: { code: 'PAYLOAD_TOO_LARGE' },
    });

    let last = await handler(request('/health'));
    for (let index = 0; index < 130; index += 1) {
      last = await handler(request('/health'));
    }
    expect(last.status).toBe(429);
    expect(last.body).toMatchObject({ error: { code: 'RATE_LIMITED' } });
  });
});


describe('config validation', () => {
  it('rejects weak production key', () => {
    expect(() =>
      loadConfig({ env: {}, enabled: true, environment: 'PRODUCTION', apiKey: 'short', productCode: 'P', allowedOrigins: [] }),
    ).toThrow(/at least 32/);
  });

  it('rejects placeholder production key', () => {
    expect(() =>
      loadConfig({ env: {}, enabled: true, environment: 'PRODUCTION', apiKey: 'placeholder-key-0123456789abcdef01', productCode: 'P', allowedOrigins: [] }),
    ).toThrow(/placeholder/);
  });

  it('rejects secondary equal to primary', () => {
    expect(() =>
      loadConfig({ env: {}, enabled: true, environment: 'DEVELOPMENT', apiKey: TEST_KEY_K1, apiKeySecondary: TEST_KEY_K1, productCode: 'P' }),
    ).toThrow(/must differ/);
  });

  it('rejects weak secondary when provided', () => {
    expect(() =>
      loadConfig({ env: {}, enabled: true, environment: 'DEVELOPMENT', apiKey: TEST_KEY_K1, apiKeySecondary: 'short', productCode: 'P' }),
    ).toThrow(/at least 32/);
  });

  it('allows empty key when disabled in production', () => {
    const cfg = loadConfig({ env: {}, enabled: false, environment: 'PRODUCTION', apiKey: '', productCode: 'P' });
    expect(cfg.enabled).toBe(false);
  });
});
