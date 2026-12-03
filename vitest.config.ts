import { defineConfig } from 'vitest/config';
import { resolve } from 'path';

export default defineConfig({
  resolve: {
    alias: {
      '@cronzivo/contract': resolve('./packages/contract/index.ts'),
      '@cronzivo/core': resolve('./packages/core/index.ts'),
      '@cronzivo/store-mongo': resolve('./packages/store-mongo/index.ts'),
      '@cronzivo/express': resolve('./packages/express/index.ts'),
      '@cronzivo/nest': resolve('./packages/nest/index.ts'),
      '@cronzivo/next': resolve('./packages/next/index.ts'),
    },
  },
  test: {
    environment: 'node',
    globals: true,
    include: ['packages/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 60000,
  },
});
