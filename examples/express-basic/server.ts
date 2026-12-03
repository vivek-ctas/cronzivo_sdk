import express from 'express';
import { createCronzivo } from '@cronzivo/express';

const app = express();
const cz = createCronzivo({
  config: {
    enabled: process.env.CRONZIVO_ENABLED !== 'false',
    productCode: process.env.CRONZIVO_PRODUCT_CODE ?? 'DEMO_PRODUCT',
    environment: (process.env.CRONZIVO_ENVIRONMENT as any) ?? 'DEVELOPMENT',
    apiKey: process.env.CRONZIVO_API_KEY ?? 'test-global-key-0123456789abcdef0123456789abcdef',
    mgmtPrefix: process.env.CRONZIVO_MGMT_PREFIX ?? '/internal/cron',
    allowedOrigins: (process.env.CRONZIVO_ALLOWED_ORIGINS ?? 'http://localhost:6001')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },
});

cz.job({
  id: 'cleanup_temp_files',
  name: 'Cleanup Temp Files',
  description: 'Fake cleanup job - no side effects',
  defaultExpression: '*/5 * * * *',
  defaultTimezone: 'UTC',
  concurrentSafe: true,
  capabilities: { start: true, stop: true, run: true, update_schedule: true },
  handler: async (ctx) => {
    await ctx.log('INFO', 'cleanup scan started', { dryRun: true });
    await new Promise((r) => setTimeout(r, 1500));
    return 'scanned 0 temp files';
  },
});

cz.job({
  id: 'generate_report_snapshot',
  name: 'Generate Report Snapshot',
  description: 'Fake report snapshot job - no side effects',
  defaultExpression: '0 * * * *',
  defaultTimezone: 'UTC',
  concurrentSafe: true,
  capabilities: { start: true, stop: true, run: true, update_schedule: true },
  handler: async (ctx) => {
    await ctx.log('INFO', 'report snapshot generated', { records: 0 });
    await new Promise((r) => setTimeout(r, 1500));
    return 'snapshot:empty';
  },
});

cz.job({
  id: 'sync_catalog_cache',
  name: 'Sync Catalog Cache',
  description: 'Fake cache sync job - no side effects',
  defaultExpression: '*/10 * * * *',
  defaultTimezone: 'UTC',
  concurrentSafe: false,
  capabilities: { start: true, stop: true, run: true, update_schedule: true },
  handler: async (ctx) => {
    await ctx.log('INFO', 'catalog cache sync skipped', { reason: 'demo' });
    await new Promise((r) => setTimeout(r, 1500));
    return 'synced 0 items';
  },
});

app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

app.use(cz.router());

const port = Number(process.env.PORT ?? 3000);
await cz.start();
app.listen(port, () => {
  console.log(`express-basic listening on :${port}`);
});
