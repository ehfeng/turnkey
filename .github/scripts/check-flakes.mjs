import { appendFileSync, readFileSync } from 'node:fs';

const paths = process.argv.slice(2);
if (paths.length < 1 || paths.length > 2) throw new Error('Usage: check-flakes.mjs first.tap [second.tap]');

const report = ['### Browser tests', ''];
function issue(message) {
  report.push(message);
  process.exitCode = 1;
}

// Node's TAP reporter indents nested tests. Compare their top-level parents,
// including the test number to distinguish duplicate titles across files.
function readRun(path, index) {
  const tap = readFileSync(path, 'utf8');
  const results = [...tap.matchAll(/^(not )?ok (\d+) - (.+)$/gm)];
  const plan = Number(tap.match(/^1\.\.(\d+)$/m)?.[1]);
  const counts = Object.fromEntries([...tap.matchAll(/^# (\w+) (\d+)$/gm)]
    .map(([, key, value]) => [key, Number(value)]));
  const { tests, pass, fail, cancelled, skipped, todo } = counts;
  const label = 'Run ' + (index + 1);
  if (!plan || results.length !== plan || results.some((m, i) => Number(m[2]) !== i + 1) ||
      !tests || tests !== pass + fail + cancelled + skipped + todo ||
      !/^# duration_ms [\d.]+$/m.test(tap)) {
    issue(label + ' has incomplete TAP results.');
    return;
  }
  report.push(`- ${label} passed ${pass}/${tests}, failed ${fail}, skipped ${skipped}, cancelled ${cancelled}, todo ${todo}.`);
  if (pass !== tests || results.some(m => m[1])) process.exitCode = 1;
  if (skipped || cancelled || todo) return;
  return results.map(([, failed, number, name]) => ({ title: number + ' - ' + name, failed: !!failed }));
}

const [first, second] = paths.map(readRun);
if (first && second) {
  if (first.length !== second.length || first.some((test, i) => test.title !== second[i].title)) {
    issue('The two runs reported different tests. Check the logs before classifying failures.');
  } else {
    report.push('');
    for (const [i, test] of first.entries()) {
      const other = second[i];
      if (!test.failed && !other.failed) continue;
      const finding = test.failed && other.failed ? 'Failed twice' :
        'Potential flake, failed only on run ' + (test.failed ? 1 : 2);
      report.push('    ' + finding + ' — ' + test.title);
    }
  }
}
const summary = report.join('\n') + '\n';
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
