# Quickstart

```ts
import { createCronzivo } from '@cronzivo/express';
const cz = createCronzivo({
  config: {
    enabled: process.env.CRONZIVO_ENABLED === 'true',
    apiKey: process.env.CRONZIVO_API_KEY,
    productCode: 'MY_PRODUCT',
    environment: 'PRODUCTION',
    allowedOrigins: ['https://panel.example.com'],
  },
});
cz.job({ id: 'my_job', name: 'My Job', defaultExpression: '*/5 * * * *', defaultTimezone: 'UTC',
  concurrentSafe: true, capabilities:{start:true,stop:true,run:true,update_schedule:true},
  handler: async (ctx) => { await ctx.log('INFO','ok'); } });
app.use(cz.middleware());
cz.start();
```

Required env: `CRONZIVO_ENABLED`, `CRONZIVO_API_KEY` (>=32 chars, not placeholder), `CRONZIVO_PRODUCT_CODE`, `CRONZIVO_ENVIRONMENT`, `CRONZIVO_ALLOWED_ORIGINS`.
