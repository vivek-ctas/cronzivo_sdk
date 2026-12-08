import { readFileSync } from 'node:fs';
import { defineConfig, type Options } from 'tsup';

const contractPkg = JSON.parse(
  readFileSync(new URL('./packages/contract/package.json', import.meta.url), 'utf8'),
) as { version: string };

const external = [
  '@cronzivo/contract',
  '@cronzivo/core',
  '@cronzivo/store-mongo',
  '@cronzivo/express',
  '@cronzivo/nest',
  '@cronzivo/next',
  'cron-parser',
  'express',
  'mongodb',
  '@nestjs/common',
  '@nestjs/core',
  'reflect-metadata',
  'rxjs',
];

const pkg = (name: string): Options => ({
    entry: [`packages/${name}/index.ts`],
    outDir: `packages/${name}/dist`,
    format: ['esm', 'cjs'],
    dts: true,
    sourcemap: true,
    clean: true,
    splitting: false,
    treeshake: true,
    target: 'node20',
    platform: 'node',
    external,
    define: {
      __CRONZIVO_VERSION__: JSON.stringify(contractPkg.version),
    },
    outExtension: ({ format }) => ({
      js: format === 'cjs' ? '.cjs' : '.js',
    }),
  });

export default defineConfig([
  pkg('contract'),
  pkg('core'),
  pkg('store-mongo'),
  pkg('express'),
  pkg('nest'),
  pkg('next'),
]);
