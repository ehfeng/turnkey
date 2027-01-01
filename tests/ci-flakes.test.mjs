import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('../.github/scripts/check-flakes.mjs', import.meta.url));
function check(...runs) {
  const dir = mkdtempSync(join(tmpdir(), 'turnkey-flakes-'));
  try {
    const summary = join(dir, 'summary');
    const paths = runs.map((text, i) => {
      const path = join(dir, i + '.tap');
      writeFileSync(path, text);
      return path;
    });
    const { status, stderr } = spawnSync(process.execPath, [checker, ...paths], {
      env: { ...process.env, GITHUB_STEP_SUMMARY: summary }, encoding: 'utf8',
    });
    assert.equal(stderr, '');
    return { status, summary: readFileSync(summary, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Exercise the actual reporter used by the workflow.
function tap(...outcomes) {
  const script = outcomes.map((outcome, i) =>
    `test('case ${i}', {skip: ${outcome === 'skip'}}, () => { if (${outcome === 'fail'}) throw Error('failed'); });`
  ).join('\n');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // Child tests need their own TAP stream.
  const { stdout, status } = spawnSync(process.execPath,
    ['--test-reporter=tap', '-e', "const test = require('node:test');\n" + script], { env, encoding: 'utf8' });
  assert.equal(status, outcomes.includes('fail') ? 1 : 0);
  return stdout;
}

test('a single run or both nightly runs must complete with zero skips', () => {
  const pass = tap('pass');
  const fail = tap('fail');
  const skip = tap('skip');
  assert.equal(check(pass).status, 0);
  assert.equal(check(pass, pass).status, 0);
  assert.equal(check(fail).status, 1);
  assert.equal(check(fail, pass).status, 1);
  assert.match(check(pass, skip).summary, /skipped 1/);
  assert.equal(check(skip).status, 1);
  assert.equal(check(pass, pass.replaceAll('case 0', 'other case')).status, 1);
  assert.equal(check(pass, pass.split('# duration_ms')[0]).status, 1);
  assert.equal(check('').status, 1);
});

test('nightly reports one-off failures in either direction and repeated failures', () => {
  const { status, summary } = check(tap('fail', 'pass', 'fail'), tap('pass', 'fail', 'fail'));
  assert.equal(status, 1);
  assert.match(summary, /Potential flake, failed only on run 1 .*case 0/);
  assert.match(summary, /Potential flake, failed only on run 2 .*case 1/);
  assert.match(summary, /Failed twice .*case 2/);
});
