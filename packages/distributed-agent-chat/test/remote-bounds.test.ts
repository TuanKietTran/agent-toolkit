import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import dacApproval from '../src/remote/drivers/pi-approval';
import { listProjects } from '../src/remote/machine';

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'dac-bounds-'));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  mkdirSync(join(root, 'app'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(join(root, 'app'), join(root, 'alias'), 'dir');
  symlinkSync(outside, join(root, 'escape'), 'dir');
  symlinkSync(outside, join(root, 'app', 'out'), 'dir');
  symlinkSync(join(outside, 'missing'), join(root, 'app', 'dangling'), 'dir');
  return { base, root, outside };
}

test('listProjects keeps only links inside the served folder', async () => {
  const { base, root } = fixture();
  try {
    assert.deepEqual(await listProjects(root), ['alias', 'app']);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('acceptEdits allows writes only inside the project folder', async () => {
  const { base, root, outside } = fixture();
  const prevCwd = process.cwd();
  const prevMode = process.env.DAC_PI_MODE;
  try {
    process.chdir(join(root, 'app'));
    process.env.DAC_PI_MODE = 'acceptEdits';
    let handler: any;
    dacApproval({ on: (_: string, h: any) => { handler = h; } });
    const ctx = { hasUI: true, ui: { select: async () => 'Deny' } };
    assert.equal(await handler({ toolName: 'write', input: { path: 'src/new.ts' } }, ctx), undefined);
    for (const path of [join(outside, 'x'), '../x', '~/x', 'out/x', 'dangling']) {
      assert.equal((await handler({ toolName: 'write', input: { path } }, ctx))?.block, true);
    }
  } finally {
    process.chdir(prevCwd);
    if (prevMode === undefined) delete process.env.DAC_PI_MODE; else process.env.DAC_PI_MODE = prevMode;
    rmSync(base, { recursive: true, force: true });
  }
});

test('full mode allows any tool without asking', async () => {
  const prevMode = process.env.DAC_PI_MODE;
  try {
    process.env.DAC_PI_MODE = 'full';
    let handler: any;
    dacApproval({ on: (_: string, h: any) => { handler = h; } });
    let selected = false;
    const ctx = { hasUI: true, ui: { select: async () => { selected = true; return 'Deny'; } } };
    assert.equal(await handler({ toolName: 'bash', input: { command: 'rm x' } }, ctx), undefined);
    assert.equal(selected, false);
  } finally {
    if (prevMode === undefined) delete process.env.DAC_PI_MODE; else process.env.DAC_PI_MODE = prevMode;
  }
});
