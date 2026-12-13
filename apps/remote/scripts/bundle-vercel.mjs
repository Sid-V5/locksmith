import { build } from 'esbuild';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(rootDir, 'vercel-dist');
mkdirSync(resolve(outDir, 'api'), { recursive: true });

await build({
  entryPoints: [resolve(rootDir, 'src/vercel-entry.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: resolve(outDir, 'api/index.mjs'),
  banner: {
    js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
  },
  sourcemap: false,
  minify: false,
});

copyFileSync(resolve(rootDir, 'vercel.json'), resolve(outDir, 'vercel.json'));
writeFileSync(
  resolve(outDir, 'package.json'),
  JSON.stringify(
    {
      name: 'locksmith-a2a',
      version: '1.0.0',
      private: true,
      type: 'module',
      engines: { node: '22.x' },
    },
    null,
    2,
  ) + '\n',
);

console.log('Built self-contained Vercel Fluid Compute package in vercel-dist/');
