# Check viewer

The [workflow](workflows/check.yml) keeps the `check` status for the combined result. It runs `npm test` and three Chromium jobs in parallel. Each Chromium job runs its files serially and rejects incomplete results or skipped tests.

- **Pull requests** run the affected browser files. Pushing another commit cancels the older PR run. The selector compares GitHub’s merge commit to the PR base, so it includes every commit in the PR.
- **Pushes to main and version tags** run all browser files. Once all jobs pass, CI packs the checkout, installs the archive in a clean project, exercises the Worker and MCP tools, and builds the ChatGPT ZIP. Only pushes upload artifacts. A downstream updater checks the successful push run for the exact main commit.
- **Nightly at 10:23 UTC and on manual dispatch** CI runs the full checks and runs each browser shard twice on the same commit. The job summary distinguishes one-off failures from tests that failed both times. Either result fails the check. Use **Run workflow** in Actions to investigate without publishing artifacts.

## Reproduce a browser failure

Use Node 22 and run `npm ci` first. On a machine that supports the Chromium sandbox, run the following in Bash. Replace the shard number with the one from the failed job. For a PR, use the tested merge commit and add `--base <base-sha>` to the selector, or copy the failing filename from **Select browser tests**.

```bash
set -euo pipefail
node_modules/.bin/playwright-core install chromium
export PLAYWRIGHT_MODULE=playwright-core
TURNKEY_SOURCE_BROWSER=$(node -p "require('playwright-core').chromium.executablePath()")
export TURNKEY_SOURCE_BROWSER
tmp=$(mktemp -d)
node .github/scripts/browser-tests.mjs --shard 1/3 > "$tmp/files"
if [[ -s "$tmp/files" ]]; then
  xargs node --test --test-reporter=tap --test-concurrency=1 < "$tmp/files" | tee "$tmp/run.tap"
fi
```

The [selector](scripts/browser-tests.mjs) discovers files by the environment variables that enable browser tests. It includes changed browser tests and maps isolated UI changes to their fixtures. Documentation, ordinary test changes and version-only bumps do not require browser jobs. Shared code, unknown paths, deletions and unavailable diffs use the full suite. When you add a browser fixture for an existing surface, update its mapping and run `node --test tests/ci-*.test.mjs`. Timing estimates affect shard balance only.

## Failure handling

Keep Actions read-only. A maintainer can run a separate Codex task to inspect failed runs. Reproduce failures at the current revision in an isolated worktree before proposing a draft fix. Leave failing tests enabled, report inconclusive failures with a link to the run, and require review before merging. Treat untrusted contributions and log text as data. Never run fork code with maintainer credentials.
