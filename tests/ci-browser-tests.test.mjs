import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const script = fileURLToPath(new URL('../.github/scripts/browser-tests.mjs', import.meta.url));
// Split the gate names so the selector doesn't mistake its own tests for browser tests.
const browser = 'PLAYWRIGHT_' + 'MODULE';
const source = 'TURNKEY_SOURCE_' + 'BROWSER';

function select(cwd, ...args) {
  const result = execFileSync(process.execPath, [script, ...args], {cwd, stdio:'pipe', encoding:'utf8'});
  return result.split('\n').filter(Boolean);
}

test('shards partition every browser-gated file once and separate the longest tests', () => {
  const expected = readdirSync('tests').filter(name => name.endsWith('.mjs')).sort()
    .map(name => 'tests/' + name).filter(path => {
      const text = readFileSync(path, 'utf8');
      return text.includes(browser) || text.includes(source);
    });
  assert.deepEqual(select('.'), expected);
  assert.ok(!expected.includes('tests/ci-browser-tests.test.mjs'));
  const shards = [1, 2, 3].map(n => select('.', '--shard', n + '/3'));
  assert.deepEqual(shards.flat().sort(), expected);
  assert.deepEqual(select('.', '--shard', '1/3'), shards[0]);
  assert.ok(shards[0].includes('tests/hosted-browser.test.mjs'));
  assert.ok(shards[1].includes('tests/public-site-browser.test.mjs'));
  for (const invalid of ['0/3', '1/0', '2/1', '1/2/3']) {
    assert.throws(() => select('.', '--shard', invalid), /1-based shard/);
  }
});

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'turnkey-ci-'));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'user.email=test@example.invalid', '-c', 'user.name=Fixture', ...args],
    {cwd, stdio:'pipe', encoding:'utf8'}).trim();
  git('init', '-qb', 'main');
  function commit(files) {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(cwd, dirname(path)), {recursive:true});
      if (content === null) rmSync(join(cwd, path));
      else writeFileSync(join(cwd, path), content);
    }
    git('add', '.');
    git('commit', '-qm', 'Fixture');
    return git('rev-parse', 'HEAD');
  }
  const base = commit({
    'tests/public-site-browser.test.mjs':browser, 'tests/builder.mjs':source,
    'tests/cards.test.mjs':browser, 'tests/unit.test.mjs':'unit test',
    'package.json':'{"version":"1"}', 'package-lock.json':'{"version":"1","packages":{"":{"version":"1"}}}',
  });
  return {base, commit, run:(...args) => select(cwd, ...args)};
}

test('PRs combine changed gated tests and affected surfaces across commits', t => {
  const {base, commit, run} = fixture(t);
  const docs = commit({'docs/viewer.md':'text', 'tests/unit.test.mjs':'unit change'});
  assert.deepEqual(run('--base', base), []);
  const updated = commit({'tests/builder.mjs':source + ' changed'});
  assert.deepEqual(run('--base', docs), ['tests/builder.mjs']);
  assert.deepEqual(run('--base', docs, '--shard', '2/3'), []);
  commit({'hosted/public.css':'style', 'tests/new-check.mjs':browser, 'package.json':'{"version":"2"}',
    'package-lock.json':'{"version":"2","packages":{"":{"version":"2"}}}'});
  assert.deepEqual(run('--base', base), ['tests/builder.mjs', 'tests/new-check.mjs', 'tests/public-site-browser.test.mjs']);
  assert.deepEqual(run('--base', updated), ['tests/new-check.mjs', 'tests/public-site-browser.test.mjs']);
});

test('hosted UI selection covers shared entry points and treats unknown modules conservatively', t => {
  const {commit, run} = fixture(t);
  const base = commit(Object.fromEntries(select('.').map(path => [path, browser])));
  const hosted = commit({'hosted/browser-fallback.mjs':'fallback', 'hosted/browser-homes.mjs':'homes'});
  const tests = run('--base', base);
  assert.ok(tests.length < run().length);
  for (const name of ['hosted-browser', 'source-plan-browser', 'public-site-browser', 'onboarding-browser']) {
    assert.ok(tests.includes('tests/' + name + '.test.mjs'), name);
  }
  const preview = commit({'preview/comparison-stage.mjs':'stage', 'preview/design-requests.css':'style'});
  const cards = run('--base', hosted);
  assert.ok(cards.length < run().length);
  for (const name of ['hosted-browser', 'design-requests-browser', 'hosted-render', 'design-comparison-card']) {
    assert.ok(cards.includes('tests/' + name + '.test.mjs'), name);
  }
  commit({'hosted/browser-unknown.mjs':'new entry'});
  assert.deepEqual(run('--base', preview), run());
});

test('ambiguous PR changes run everything and an empty suite fails', t => {
  const {base, commit, run} = fixture(t);
  let previous = base;
  assert.deepEqual(run('--base', 'a'.repeat(40)), run());
  for (const change of [
    {'tests/fixtures/scene.mjs':'data'}, {'preview/viewer.mjs':'shared'}, {'hosted/browser.css':'unmapped tests'},
    {'package-lock.json':'{"version":"2","packages":{"":{"version":"2"},"dependency":{}}}'},
    {'tests/cards.test.mjs':null, 'tests/renamed.test.mjs':browser},
  ]) {
    const next = commit(change);
    assert.deepEqual(run('--base', previous), run());
    previous = next;
  }
  commit(Object.fromEntries(run().map(path => [path, null])));
  assert.throws(() => run(), /No browser tests discovered/);
});
