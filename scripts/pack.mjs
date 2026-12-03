import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dests = process.argv.slice(2).map((d) => path.resolve(process.cwd(), d));
if (dests.length === 0) {
  console.error('Usage: npm run pack:all -- <dest-dir> [dest-dir...]');
  process.exit(1);
}
for (const dest of dests) mkdirSync(dest, { recursive: true });

const packagesDir = path.join(root, 'packages');
const pkgs = readdirSync(packagesDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => path.join(packagesDir, d.name))
  .sort();

for (const pkgDir of pkgs) {
  const out = execFileSync('npm', ['pack', '--json', '--pack-destination', pkgDir], {
    cwd: pkgDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [{ filename }] = JSON.parse(out);
  const src = path.join(pkgDir, filename);
  for (const dest of dests) {
    cpSync(src, path.join(dest, filename));
  }
  console.log(filename);
}
