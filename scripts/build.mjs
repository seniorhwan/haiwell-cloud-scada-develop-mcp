import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const distDir = path.resolve(process.cwd(), 'dist');
fs.mkdirSync(distDir, { recursive: true });

await Promise.all([
  build({
    entryPoints: ['src/mcp/cli.ts'],
    outfile: 'dist/cli.js',
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    packages: 'external',
    sourcemap: false,
    banner: {
      js: '#!/usr/bin/env node',
    },
  }),
  build({
    entryPoints: ['server.ts'],
    outfile: 'dist/server.js',
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    packages: 'external',
    sourcemap: false,
  }),
]);

fs.chmodSync(path.join(distDir, 'cli.js'), 0o755);
console.log('[build] Built dist/cli.js (executable) and dist/server.js cleanly via esbuild.');
