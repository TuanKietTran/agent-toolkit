// Bundles remote control into two self-contained programs that run with plain `node`:
//   dist/remote/server/server.mjs + ui/        the coordinator
//   dist/remote/dac/dac.mjs + pi-approval.ts   the `dac` command for machines
// `node scripts/remote/build.mjs server` or `... dac` builds one of them.
import { chmod, cp, rm } from 'node:fs/promises';
import { build } from 'esbuild';

const only = process.argv[2];
const requireShim = "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);";
const common = { bundle: true, platform: 'node', format: 'esm', target: 'node22', legalComments: 'none', logLevel: 'warning' };

if (only !== 'dac') {
  await rm('dist/remote/server', { recursive: true, force: true });
  await build({ ...common, entryPoints: ['src/remote/server.ts'], outfile: 'dist/remote/server/server.mjs', banner: { js: requireShim } });
  await cp('src/remote/ui', 'dist/remote/server/ui', { recursive: true });
  console.log('dist/remote/server/server.mjs');
}
if (only !== 'server') {
  await rm('dist/remote/dac', { recursive: true, force: true });
  await build({ ...common, entryPoints: ['src/remote/cli.ts'], outfile: 'dist/remote/dac/dac.mjs', banner: { js: `#!/usr/bin/env node\n${requireShim}` } });
  await cp('src/remote/drivers/pi-approval.ts', 'dist/remote/dac/pi-approval.ts');
  await chmod('dist/remote/dac/dac.mjs', 0o755);
  console.log('dist/remote/dac/dac.mjs');
}
