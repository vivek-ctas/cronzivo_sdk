import { MongoClient, ObjectId } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  TEST_KEY_K1,
  type CronJobDefinition,
  type CronzivoConfig,
} from '@cronzivo/contract';
import { CronManager, loadConfig, sanitizeText } from '@cronzivo/core';
import {
  MongoCronStore,
  assertTestMongoUri,
  CRONZIVO_COLLECTIONS,
} from './index';

const BASE_URI =
  process.env.CRONZIVO_TEST_MONGO_URI ??
  'mongodb://127.0.0.1:27017/cronzivo_sdk_conformance_test';
const DB_NAME = assertTestMongoUri(BASE_URI);

const job = (
  id: string,
  handler: CronJobDefinition['handler'] = () => 'ok',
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
  requestId: 'req-mongo',
  ip: '127.0.0.1',
  tokenJti: 'jti-mongo',
  userAgent: 'vitest',
  source: 'cronzivo-panel',
});

const config = (patch: Partial<CronzivoConfig> = {}): CronzivoConfig => ({
  ...loadConfig({
    env: {},
    enabled: true,
    apiKey: TEST_KEY_K1,
    productCode: 'DEMO_PRODUCT',
    environment: 'DEVELOPMENT',
  }),
  ...patch,
});

let client: MongoClient;
let store: MongoCronStore;

beforeAll(async () => {
  client = new MongoClient(BASE_URI);
  await client.connect();
  await client.db(DB_NAME).dropDatabase();
  store = new MongoCronStore({
    uri: BASE_URI,
    dbName: DB_NAME,
    requireTestDatabase: true,
    executionRetentionDays: 30,
    logRetentionDays: 30,
    auditRetentionDays: 90,
  });
  await store.init();
});

afterAll(async () => {
  await store.close();
  await client.db(DB_NAME).dropDatabase();
  await client.close();
});

beforeEach(async () => {
  const db = client.db(DB_NAME);
  await Promise.all([
    db.collection(CRONZIVO_COLLECTIONS.schedules).deleteMany({}),
    db.collection(CRONZIVO_COLLECTIONS.executions).deleteMany({}),
    db.collection(CRONZIVO_COLLECTIONS.logs).deleteMany({}),
    db.collection(CRONZIVO_COLLECTIONS.audits).deleteMany({}),
  ]);
});

describe('Mongo store safety and schema', () => {
  it('refuses non-test databases when required', () => {
    expect(() =>
      new MongoCronStore({
        uri: 'mongodb://127.0.0.1:27017/cronzivo_production',
        requireTestDatabase: true,
      }),
    ).toThrow(/refusing to use non-test MongoDB database/);
    expect(DB_NAME).toMatch(/test/i);
  });

  it('creates the four CronZivo collections', async () => {
    const names = (
      await client.db(DB_NAME).listCollections().toArray()
    ).map((entry) => entry.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'tbl_cron_schedules',
        'tbl_cron_executions',
        'tbl_cron_job_logs',
        'tbl_cron_management_audits',
      ]),
    );
  });

  it('creates the contract indexes and retention TTLs', async () => {
    const db = client.db(DB_NAME);
    const schedules = await db
      .collection('tbl_cron_schedules')
      .indexes();
    expect(
      schedules.some((index) => index.key.job_id === 1 && index.unique),
    ).toBe(true);
    expect(schedules.some((index) => index.key.enabled === 1)).toBe(true);
    expect(schedules.some((index) => index.key.lock_expires_at === 1)).toBe(
      true,
    );

    const executions = await db
      .collection('tbl_cron_executions')
      .indexes();
    expect(
      executions.some(
        (index) => index.key.job_id === 1 && index.key.started_at === -1,
      ),
    ).toBe(true);
    expect(
      executions.some(
        (index) => index.key.status === 1 && index.key.started_at === -1,
      ),
    ).toBe(true);
    expect(
      executions.find((index) => index.name === 'cron_execution_ttl')
        ?.expireAfterSeconds,
    ).toBe(30 * 86400);

    const logs = await db.collection('tbl_cron_job_logs').indexes();
    expect(
      logs.some(
        (index) =>
          index.key.execution_id === 1 && index.key.seq === 1,
      ),
    ).toBe(true);
    expect(
      logs.find((index) => index.name === 'cron_job_log_ttl')
        ?.expireAfterSeconds,
    ).toBe(30 * 86400);

    const audits = await db
      .collection('tbl_cron_management_audits')
      .indexes();
    expect(
      audits.some(
        (index) => index.key.outcome === 1 && index.key.ts === -1,
      ),
    ).toBe(true);
    expect(
      audits.find(
        (index) => index.name === 'tbl_cron_management_audits_ttl',
      )?.expireAfterSeconds,
    ).toBe(90 * 86400);
  });
});

describe('schedule persistence', () => {
  it('seeds schedules once and preserves custom updates', async () => {
    await store.seedSchedules([job('seeded_job')]);
    const seeded = await store.getSchedule('seeded_job');
    expect(seeded).toMatchObject({
      job_id: 'seeded_job',
      enabled: true,
      cron_expression: '0 0 1 1 *',
      timezone: 'UTC',
      source: 'default',
      version: 1,
    });

    const updated = await store.updateSchedule('seeded_job', {
      cron_expression: '*/5 * * * *',
      timezone: 'Asia/Kolkata',
      source: 'custom',
      updated_by: 'cronzivo-panel',
      expectedVersion: 1,
    });
    expect(updated).toMatchObject({
      cron_expression: '*/5 * * * *',
      timezone: 'Asia/Kolkata',
      source: 'custom',
      version: 2,
    });

    await store.seedSchedules([job('seeded_job')]);
    expect(await store.getSchedule('seeded_job')).toMatchObject({
      cron_expression: '*/5 * * * *',
      source: 'custom',
      version: 2,
    });
  });

  it('enforces optimistic versions and enable/disable', async () => {
    await store.seedSchedules([job('version_job')]);
    expect(
      await store.updateSchedule('version_job', {
        cron_expression: '*/2 * * * *',
        timezone: 'UTC',
        source: 'custom',
        updated_by: 'tester',
        expectedVersion: 99,
      }),
    ).toBeNull();

    const enabled = await store.setScheduleEnabled('version_job', false);
    expect(enabled?.enabled).toBe(false);
    expect(await store.listSchedules(['version_job'])).toHaveLength(1);
    expect(await store.listSchedules([])).toEqual([]);
  });

  it('acquires, releases and expires cross-process leases', async () => {
    await store.seedSchedules([job('lease_job')]);
    const now = new Date();
    expect(
      await store.acquireLease(
        'lease_job',
        'exec-1',
        now,
        new Date(now.getTime() + 60_000),
      ),
    ).toBe(true);
    expect(
      await store.acquireLease(
        'lease_job',
        'exec-2',
        now,
        new Date(now.getTime() + 60_000),
      ),
    ).toBe(false);
    expect(await store.isLeaseHeld('lease_job', now)).toBe(true);

    await store.releaseLease('lease_job', 'exec-2');
    expect(await store.isLeaseHeld('lease_job', now)).toBe(true);
    await store.releaseLease('lease_job', 'exec-1');
    expect(await store.isLeaseHeld('lease_job', now)).toBe(false);

    expect(
      await store.acquireLease(
        'lease_job',
        'exec-3',
        now,
        new Date(now.getTime() - 1),
      ),
    ).toBe(true);
    expect(await store.isLeaseHeld('lease_job', now)).toBe(false);
    expect(
      await store.acquireLease(
        'lease_job',
        'exec-4',
        now,
        new Date(now.getTime() + 60_000),
      ),
    ).toBe(true);
  });
});

describe('executions, logs and audit persistence', () => {
  it('creates, finishes and pages executions newest first', async () => {
    await store.seedSchedules([job('history_job')]);
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const executionId = `exec-${index}`;
      ids.push(executionId);
      await store.createExecution({
        jobId: 'history_job',
        executionId,
        trigger: index === 0 ? 'SCHEDULED' : 'MANUAL',
        triggeredBy: index === 0 ? 'system' : 'cronzivo-panel',
      });
      await store.finishExecution({
        executionId,
        status: index === 2 ? 'FAILED' : 'SUCCESS',
        startedAt: new Date(Date.now() - 100),
        summary: `summary ${index}`,
        errorMessage: index === 2 ? 'failed hard' : null,
      });
    }

    const last = await store.getLastExecutions(['history_job']);
    expect(last.get('history_job')?.execution_id).toBe('exec-2');

    const firstPage = await store.listExecutions({
      jobId: 'history_job',
      limit: 2,
    });
    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.next_cursor).toBeTruthy();

    const secondPage = await store.listExecutions({
      jobId: 'history_job',
      limit: 2,
      cursor: firstPage.next_cursor!,
    });
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.next_cursor).toBeNull();

    const filtered = await store.listExecutions({
      jobId: 'history_job',
      limit: 10,
      status: 'FAILED',
      trigger: 'MANUAL',
    });
    expect(filtered.items.map((row) => row.execution_id)).toEqual(['exec-2']);

    await expect(
      store.listExecutions({
        jobId: 'history_job',
        limit: 2,
        cursor: 'not-a-cursor',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('writes ordered logs, caps lines and redacts secrets', async () => {
    await store.seedSchedules([job('log_job')]);
    await store.createExecution({
      jobId: 'log_job',
      executionId: 'log-exec',
      trigger: 'MANUAL',
      triggeredBy: 'cronzivo-panel',
    });
    const token =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJjcm9ueml2byJ9.abc';
    await store.writeLog({
      jobId: 'log_job',
      executionId: 'log-exec',
      level: 'INFO',
      message: `token ${token} and Bearer abc.def`,
      data: { token },
    });
    await store.writeLog({
      jobId: 'log_job',
      executionId: 'log-exec',
      level: 'WARN',
      message: 'second line',
    });

    const page = await store.listLogs({ jobId: 'log_job', limit: 10 });
    expect(page.items).toHaveLength(2);
    expect(page.items[0]?.seq).toBe(2);
    expect(page.items[1]?.message).toBe(
      'token [redacted-token] and Bearer [redacted]',
    );
    expect(page.items[1]?.data).toEqual({ token });

    for (let index = 0; index < 505; index += 1) {
      await store.writeLog({
        jobId: 'log_job',
        executionId: 'log-exec',
        level: 'INFO',
        message: `line ${index}`,
      });
    }
    const capped = await store.listLogs({ jobId: 'log_job', limit: 200 });
    expect(capped.items[0]?.seq).toBe(500);
  });

  it('writes audit rows with filters and shared bulk ids', async () => {
    const bulkId = new ObjectId().toHexString();
    for (const command of ['START', 'BULK_RUN']) {
      await store.writeAudit({
        jobId: 'audit_job',
        command,
        outcome: command === 'START' ? 'SUCCESS' : 'REJECTED',
        before: { enabled: true },
        after: null,
        bulkId,
        errorCode: command === 'START' ? null : 'JOB_ALREADY_RUNNING',
        context: audit(),
      });
    }

    const all = await store.listAudit({ jobId: 'audit_job', limit: 10 });
    expect(all.items).toHaveLength(2);
    expect(all.items[0]).toMatchObject({
      command: 'BULK_RUN',
      outcome: 'REJECTED',
      bulk_id: bulkId,
      actor: {
        source: 'cronzivo-panel',
        token_jti: 'jti-mongo',
        ip: '127.0.0.1',
        user_agent: 'vitest',
      },
    });

    const rejected = await store.listAudit({
      jobId: 'audit_job',
      limit: 10,
      outcome: 'REJECTED',
      command: 'BULK_RUN',
    });
    expect(rejected.items).toHaveLength(1);

    const global = await store.listAudit({ limit: 10 });
    expect(global.items).toHaveLength(2);
  });
});

describe('manager integration on MongoDB', () => {
  it('runs a job end to end with Mongo persistence', async () => {
    const manager = new CronManager({
      config: config(),
      store,
      jobs: [
        job('mongo_job', async (ctx) => {
          await ctx.log('INFO', 'from mongo test');
          return { persisted: true };
        }),
      ],
    });
    await manager.start();

    const accepted = await manager.runManual('mongo_job', audit());
    const deadline = Date.now() + 5000;
    let finished = false;
    while (Date.now() < deadline && !finished) {
      const page = await manager.executions('mongo_job', { limit: 5 });
      finished = page.items.some(
        (entry) =>
          entry.execution_id === accepted.execution_id &&
          entry.status === 'SUCCESS',
      );
      if (!finished) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(finished).toBe(true);

    const logs = await manager.logs('mongo_job', { limit: 10 });
    expect(logs.items.map((entry) => entry.message)).toContain(
      'from mongo test',
    );
    const auditPage = await manager.audit('mongo_job', { limit: 10 });
    expect(auditPage.items[0]?.command).toBe('RUN');

    await manager.stop();
  });

  it('keeps sanitizeText contract-compatible', () => {
    expect(sanitizeText(new Error('boom'), 10)).toBe('boom');
    expect(sanitizeText('Bearer abc', 100)).toBe('Bearer [redacted]');
  });
});
