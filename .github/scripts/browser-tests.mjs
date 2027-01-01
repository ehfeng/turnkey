import {execFileSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {isDeepStrictEqual, parseArgs} from 'node:util';

// Discover by the same gates npm test skips, including files without a browser suffix.
const suite = readdirSync('tests').sort().filter(name => name.endsWith('.mjs'))
  .map(name => 'tests/' + name)
  .filter(path => /PLAYWRIGHT_MODULE|TURNKEY_SOURCE_BROWSER/.test(readFileSync(path, 'utf8')));
if (!suite.length) throw new Error('No browser tests discovered');
if (suite.some(path => !/^tests\/[\w.-]+\.mjs$/.test(path))) throw new Error('Invalid browser test filename');

// Only narrow independent surfaces. Shared viewer code, fixtures, configuration
// and unrecognized paths always run the full suite.
const surfaces = [
  {
    paths:['public', 'public-canopy', 'public-dimensions', 'public-furniture', 'public-guide', 'public-home',
      'public-layouts', 'public-model', 'public-policies', 'public-room', 'public-site', 'public-tree']
      .map(name => 'hosted/' + name + '.mjs').concat('hosted/public.css', 'hosted/public-guide.css'),
    tests:['public-site-browser'],
  }, {
    paths:['hosted/browser-design-requests.mjs', 'preview/design-requests.mjs', 'preview/design-requests.css',
      'preview/design-request-plan.mjs', 'preview/design-request-spatial.mjs'],
    tests:['design-requests-browser', 'onboarding-browser', 'hosted-browser'],
  }, {
    paths:['preview/comparison-stage.mjs', 'shared/design-comparison.mjs'],
    tests:['comparison-stage-browser', 'design-comparison-card', 'project-comparison-browser', 'hosted-render'],
  }, {
    paths:['browser', 'browser-fallback', 'browser-framing', 'browser-homes', 'browser-links', 'browser-page',
      'browser-performance', 'browser-project-menu', 'browser-review', 'browser-saved-view', 'browser-share',
      'browser-view-tools', 'onboarding', 'reviewer-page']
      .map(name => 'hosted/' + name + '.mjs').concat('hosted/browser.css', 'hosted/browser-share.css'),
    tests:['hosted-browser', 'hosted-geometry-browser', 'native-saved-scene', 'onboarding-browser',
      'home-deletion-browser', 'reviewer-browser', 'review-furniture-browser', 'project-members-browser',
      'share-dialog-browser', 'sharing', 'design-requests-browser', 'source-plan-browser', 'public-site-browser'],
  },
];

function git(...args) {
  return execFileSync('git', args, {encoding:'utf8', stdio:'pipe'});
}

// Turnkey increments the package and lockfile version for most app changes.
function withoutVersion(json, path) {
  const data = JSON.parse(json);
  delete data.version;
  if (path === 'package-lock.json') delete data.packages[''].version;
  return data;
}

function affected(base) {
  if (!base || !/^[0-9a-f]{7,64}$/.test(base)) return suite;
  const selected = new Set();
  try {
    // GitHub checks out a merge commit. Its diff against the PR base contains
    // all PR commits. Disable rename detection so a move also reports the old path.
    const paths = git('diff', '--name-only', '-z', '--no-renames', base, 'HEAD', '--').split('\0').filter(Boolean);
    for (const path of paths) {
      if (!existsSync(path)) return suite;
      if (suite.includes(path)) {
        selected.add(path);
        continue;
      }
      if (/^(?:(?:docs\/.*|README|CHANGELOG|AGENTS)\.md|tests\/[^/]+\.test\.mjs)$/.test(path)) continue;
      if (path === 'package.json' || path === 'package-lock.json') {
        const before = withoutVersion(git('show', base + ':' + path), path);
        if (isDeepStrictEqual(before, withoutVersion(readFileSync(path, 'utf8'), path))) continue;
        return suite;
      }
      const surface = surfaces.find(group => group.paths.includes(path));
      if (!surface) return suite;
      for (const name of surface.tests) {
        const test = 'tests/' + name + '.test.mjs';
        if (!suite.includes(test)) return suite; // stale mapping
        selected.add(test);
      }
    }
  } catch {
    console.error('Could not compare against the PR base. Running all browser tests.');
    return suite;
  }
  return suite.filter(path => selected.has(path));
}

// Approximate seconds for long files from Actions run 52272117583. Estimates
// only affect placement. New files receive the typical weight automatically.
const seconds = new Map([
  ['hosted-browser', 36], ['public-site-browser', 23], ['authored-workspace-browser', 12],
  ['source-still-lighting', 12], ['review-furniture-browser', 11], ['project-comparison-browser', 10],
  ['hosted-geometry-browser', 10], ['standalone-floor-walkthrough-browser', 8],
]);
const weight = path => seconds.get(path.slice('tests/'.length, -'.test.mjs'.length)) ?? 3;

function partition(files, shard) {
  if (shard === undefined) return files;
  const [index, count] = shard.split('/').map(Number);
  if (!/^[1-9]\d*\/[1-9]\d*$/.test(shard) || !Number.isSafeInteger(count) || index > count) {
    throw new Error('Expected a 1-based shard such as 1/3');
  }
  if (index > files.length) return [];
  const bins = Array.from({length:Math.min(count, files.length)}, () => ({load:0, files:[]}));
  for (const path of files.toSorted((a, b) => weight(b) - weight(a))) {
    const bin = bins.reduce((best, next) => next.load < best.load ? next : best);
    bin.files.push(path);
    bin.load += weight(path);
  }
  return bins[index - 1].files.sort();
}

const {values} = parseArgs({options:{base:{type:'string'}, shard:{type:'string'}}});
for (const path of partition(affected(values.base), values.shard)) console.log(path);
