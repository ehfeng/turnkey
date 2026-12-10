import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateProject } from '../lib/validate.mjs';

test('large tracked files require the exact LFS filter, including paths with whitespace', async t => {
  const root = await mkdtemp(join(tmpdir(), 'turnkey-validate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const files = ['floor scan.lfs', 'old.scan', 'two\nrooms.scan', 'tiny.txt', 'removed.txt'];
  for (const file of files) await writeFile(join(root, file), '');
  await symlink('stuck.loop', join(root, 'stuck.loop'));
  execFileSync('git', ['add', '--', ...files, 'stuck.loop'], { cwd: root });
  await writeFile(join(root, '.gitattributes'), '*.lfs filter=lfs\nold.scan filter=lfs-old\n');
  for (const file of files.slice(0, 3)) await truncate(join(root, file), 10 * 1024 * 1024);
  await rm(join(root, 'removed.txt'));

  const { errors, warnings } = await validateProject(root);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, [
    'old.scan: 10.0 MB and not in Git LFS; see .gitattributes',
    'two\nrooms.scan: 10.0 MB and not in Git LFS; see .gitattributes',
  ]);
});
