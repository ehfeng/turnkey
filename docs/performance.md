# Investigate production performance

Start with the operation the user waited for. Query [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) over a specific UTC interval. Compare an equal earlier window or two releases with similar workloads. No home access, design edits or scheduled jobs are needed.

## Compiler reuse boundaries

For a fast whole-house preview followed by strict review, measure time to the first view and total time through review separately. Start with a fresh draft version. A reopened scene can carry its original profile.

| Reused work | Scope and invalidation | Evidence |
| --- | --- | --- |
| Completed scene or in-flight build | Same draft, version and compatible view. An unvalidated preview cannot authorize publication. | Check the coordinator's scene outcome before interpreting compiler times. |
| Builder JSON | The compute process can pass results once to strict review. Shared modules with arbitrary code require the same coordinator attempt and ordered group. Without that pairing only isolated jobs and restricted deterministic edits qualify. | `profile.incremental.handoffHits` counts jobs. `profile.work.builderRuns` counts executions. |
| Prepared parts | Independent builders with verified dependencies and matching inputs. Only strict successes can supply strict entries. Private storage can restore verified parts after restart. | Compare `profile.incremental.reused` with `profile.host.restoredParts`. Restoration alone does not imply a hit. |

The handoff matches editor scope, repository, commit, draft version, runtime, policy, input inventory and ordered state. The coordinator keeps the attempt ID in memory and skips pairing when a check is already pending or settled. The compute process holds at most four snapshots totaling 64 MiB, budgeting raw JSON in UTF-8. A snapshot expires after two minutes. The next eligible request removes expired entries. Review still checks placement and surfaces. Room previews and clean builds skip this handoff.

From 0.68.0 the coordinator also tells compute to skip the legacy handoff when no strict build needs the result. An absent attempt ID alone cannot convey this because older coordinators omit it on every request.

For a deterministic fixture compare the strict output ID and scene fingerprint with a clean review of the same version. Test a missed handoff as well as a hit. See the [compiler benchmark](https://github.com/ehfeng/turnkey/blob/main/tests/benchmarks/README.md#whole-house-review-in-0670).

## Query from an agent session

Use a read-only Cloudflare token scoped to the target account with **Workers Observability Read**. Set `CLOUDFLARE_API_TOKEN` through the environment. Supply `CLOUDFLARE_ACCOUNT_ID` unless the token can list exactly one account. Export `WORKER` with the deployed script name from the deployment configuration, for example `export WORKER=courtyard-app`. Start with the public app for MCP and the viewer. Use the Worker hosting the project's coordinator for edits and builds. A service binding can cross Worker boundaries.

Run this Node 22+ example as written after setting those variables. It uses the [temporary telemetry query API](https://developers.cloudflare.com/api/observability/telemetry/methods/query/) to return aggregates only. Change the `event`, `key` and `groups` line using the table below. For a narrower question add a filter such as `equals('tool','preview_working_copy')` to `filters`.

```sh
node --input-type=module <<'NODE'
const {CLOUDFLARE_API_TOKEN:token, CLOUDFLARE_ACCOUNT_ID:account, WORKER:worker} = process.env;
if (!token || !worker) throw Error('Set CLOUDFLARE_API_TOKEN and WORKER in the environment.');
async function api(path, body) {
  const response = await fetch('https://api.cloudflare.com/client/v4/'+path, {
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    ...(body && {method:'POST',body:JSON.stringify(body)})
  });
  const data = await response.json();
  if (!data.success) throw Error('Cloudflare HTTP '+response.status+' codes '+data.errors?.map(e=>e.code));
  return data.result;
}
const accounts = account ? [{id:account}] : await api('accounts');
if (accounts.length !== 1) throw Error('Set CLOUDFLARE_ACCOUNT_ID explicitly.');
const event = 'mcp_tool_call', key = 'durationMs', groups = ['version','tool','outcome'];
const to = Date.now(), from = to - 24*3600*1000;
const equals = (key,value) => ({key,value,type:'string',operation:'eq'});
const result = await api('accounts/'+accounts[0].id+'/workers/observability/telemetry/query', {
  queryId:crypto.randomUUID(), dry:true, view:'calculations', chartType:'aggregate',
  ignoreSeries:true, timeframe:{from,to},
  parameters:{
    datasets:['cloudflare-workers'], limit:100,
    filters:[equals('$workers.scriptName',worker),equals('event',event)],
    groupBys:groups.map(value=>({value,type:'string'})),
    calculations:[{operator:'count'},...['median','p95','avg','sum'].map(operator=>({operator,key,keyType:'number'}))]
  }
});
console.log(new Date(from).toISOString(),new Date(to).toISOString());
for (const {calculation,aggregates} of result.calculations) {
  console.log(calculation,aggregates.length);
  for (const {groups,value,sampleInterval} of aggregates) {
    console.log(JSON.stringify({groups,value,sampleInterval}));
  }
}
NODE
```

Match results by group fields, never by row position. If a calculation reaches 100 groups, narrow the filters and rerun. For the preceding day, use the first run's `from` as the new `to`. For a permission error report the missing access. If there are no rows, check the script, deployed version, retention, sampling and filters before concluding there was no activity. Never print credentials, download raw events or expose project diagnostics through the design MCP.

## Which measurement answers the question?

All events carry the emitting package's `version`. It can differ between the public app and coordinator. Start by including `version` and, except for motion, `outcome` in the string groups.

| Event | Numeric key | Additional groups | What it measures |
| --- | --- | --- | --- |
| `mcp_tool_call` | `durationMs` | `tool`, `scope` | One external tool handler per call, through response creation. Excludes client transfer, model thinking and discovery. Forwarding does not count twice. See [outcomes](hosted-worker.md#inspect-mcp-usage). |
| `project_edit` | `durationMs` | `operation` | Authorized `apply_project_edits`, `apply_room_edit` or browser `layout_save`. Separate success, conflict, rejected and error. A checked room edit that returns `saved: false` logs `unchanged`. The room edit timer covers the store transaction and excludes the return context refresh. Asynchronous preview work can outlive this call. |
| `project_access` | `durationMs` | `operation`, `placement` | Account app time including directory access for successful project opens, layout saves and presence connections on newly created homes. |
| `native_preview` | `durationMs` | `stage` | One actual job, including failures. Check `geometryUploads`, `geometryReused`, `sceneBytes` and the last stage reached. Separate repairs from regular saves and inherited output. |
| `source_preview` | `durationMs` | `mode`, `scene`, `still` | Current wait for a scene or still, excluding review report generation. Separate preview, deferred, background and review work. Strict checks may wait on an existing preview (`previewWaitMs`). |
| `source_build` | `durationMs` | `mode` | Actual hosted build, including transfer and cleanup. Inspect phase times and `outputFiles`, `writtenFiles` and `writtenBytes`. Counts exclude the manifest. |
| `viewer_load` | `firstViewMs` | `view` | Navigation to usable shell or sheet. Query `sceneMs`, `geometryMs`, `toolsMs` and `elapsedMs` separately. |
| `viewer_motion` | `maxGapMs` | none | Longest sampled animation gap. Divide summed `slowFrames` by summed `frames` for the fraction over 50 ms. |

For boolean groups append e.g. `{value:'roomDraft',type:'boolean'}` to `groupBys` after the string entries. Compare like workloads, including `cleanBuild`, `includeStill`, `roomDraft`, `repair` or `inherited` where relevant. Check whether their proportions changed too.

### Count shared directory calls

For a signed-in browser with a current account session, count calls across the `HOME_DIRECTORY` binding, including calls from the project coordinator. A single call can run several SQLite queries inside the directory.

| Request | 0.66.0 | 0.66.1 |
| --- | ---: | ---: |
| Redirect to an existing default home | 2 | 1 |
| Open a home by slug or project ID | 4 | 1 |
| Open the workspace shell | 3 | 1 |
| Read a private scene | 1 | 1 |
| Save a layout | 4 | 2 |
| Join live presence | 4 | 2 |

Each row covers one request. The old viewer opened with two pairs of parallel calls. Saves and joins keep a separate authorization check after the upload or revision selection. Run `node --test tests/home-routing.test.mjs tests/browser-directory-access.test.mjs` to check the counts and revocation behavior. Use live timings for latency comparisons because parallel calls, network distances and rendering all affect the wait.

### Compare regional placement

On the account app, query `project_access` by `version`, `operation`, `placement` and `outcome`. Compare counts, median and p95 for `selected` (explicit choice), `automatic` (current browser estimate), `signup` (saved sign-in estimate) and `fallback` (Western North America). Older homes created without a hint can still report `default`. Homes without a placement record produce no sample. The labels describe the creation request. They cannot confirm where Cloudflare placed the database.

Use matched disposable copies of the same layout on one release. Through account MCP, create one copy without `region` using a test account whose saved region differs from the test client’s location. Create another with an explicit hint near the client. Alternate visits from the same network. Measure `open` through the ready HTML response, `layout_save` through the save acknowledgement and `presence_join` through the WebSocket upgrade. Separate first visits from warm repeats using different time windows. Check failures separately and compare browser first view and edit-to-peer delay on the same fixtures. The Worker times exclude client transfer, rendering and subsequent socket messages. Traffic across unrelated homes alone cannot establish a speedup.

### Separate startup from transfer

For `source_build`, group by `version`, `mode`, `outcome` and `computeState`. Use boolean groups for `computePrewarm` and `parallel`. Compare equal input counts and split by cache hits. One slow request on a new deployment cannot establish a compiler regression.

- `cold` starts a container, `reused` reattaches a running container, `join` waits on an in-progress open and `ready` uses an open session. `computePrewarm` indicates a job that joins or first claims a speculative start.
- `computeWaitMs` measures this request's wait for readiness inside `jobMs`, which is itself inside `prepareMs`. A reported `computeStartupMs` covers the full cold startup, including any earlier speculative work. Do not add it to request duration. Older compute services omit these fields.
- `inputAssets` counts selected inputs. When negotiated, `cachedAssets` counts existing compute entries. `packedAssets` counts uploads served from verified storage packs. `packetReads` counts attempts including misses, and `packetWrites` counts completed pack writes. Compare these with `uploadMs` and `checkoutMs`. A clean rebuild bypasses asset reuse but can run on an already warm compiler.
- From 0.60.1, storage checks for large inventories start during job setup. Only the remaining wait for these checks contributes to `uploadMs`. A clean build can batch freshly read inputs for transport. These uploads leave `packedAssets` and `cachedAssets` at zero.

### Measure compiler reuse

For 0.63.0 or later, query successful `source_build` events. Separate clean, deferred and strict builds. Compare like inventories, runtime releases, room scopes and capture settings. Older workers omit some fields. The coordinator logs only selected numeric totals from the current build.

- `compilerMs` covers the compiler worker and `workerCpuMs` measures its thread CPU when available. On serial builds `inlineCheckoutMs` measures the Git fetch inside `buildMs`. Parallel builds report the separate `checkoutMs`. Use `buildersMs`, `assemblyMs`, `placementMs` and `surfacesMs` to locate expensive stages.
- Compare `reusedParts`, `rebuiltParts`, `eligibleParts` and `handoffHits`. The last count covers draft intermediates that avoid running builders again on a strict check. `builderRuns` includes retries. Compute the fraction of jobs that skipped execution as the sum of reused parts and handoff hits divided by the sum of those two counts and rebuilt parts. Only include groups reporting all three fields.
- Compare `builderInputBytes`, `builderOutputBytes`, `builderExecMs` and `serializeOutputMs`. A quick material edit can spend most of its time serializing geometry. `preparedBytes` counts bytes read from prepared geometry, and `rebuiltBytes` counts new normalized output from executed jobs. Both exclude unchanged markers. `analysisHits` and `analysisMisses` cover separate geometry checks.
- After process startup compare `restorePartsMs` and `restoredParts` with actual `preparedHits`. Restoring a part is useful only when its key matches. Restoration overlaps the upload phase. `savePartsMs` and `savedParts` describe index writes. Check missing values separately from zeros.

For a private, per-builder breakdown, see [the local audit command](../templates/hosted-source/README.md#incremental-builds). Keep individual profiles and paths out of production logs.

### Interpret the results

- **Slow previews.** A `scene` of `cache` replays a saved result, `join` shares work, `revision` or `draft` reuses verified output, and `build` starts work. A stored compiler profile can describe an earlier request. Check fresh `source_build` counts before attributing a slowdown to compilation. A separate still can add `renderMs`. In parallel builds `checkoutMs` and `uploadMs` overlap. Serial `buildMs` includes checkout. Inspect `prepareMs`, `outputMs` and `cleanupMs` too. An absent phase is unknown.
- **Slow 3D opens.** Count all outcomes using `elapsedMs` first. Then filter to `view=3d` and `outcome=complete`. Early `firstViewMs` with late `geometryMs` suggests checking retained asset delivery and assembly. Late `toolsMs` can involve review data. These are cumulative times from navigation, capped at 10 minutes. They do not establish GPU completion. Keep sheets, fallback, incomplete, aborted and failed loads distinct. A slow or failed open may never send a summary.
- **Stutter.** Signed-in members' foreground pages send up to one load and one motion summary. The sample covers up to 120 active frame intervals during scheduled movement such as walking, floor transitions and door animations. It ends on hide or page exit. It cannot establish whole-session FPS or all input latency. Public visitors, standalone previews and initially hidden pages do not participate. Treat browser reports as untrusted, best-effort observations.
- **Prioritize.** Report counts, outcomes, sample intervals, median and p95 for comparable groups. With few samples, flag uncertainty and avoid ranking by the tail. Use summed durations to find frequent sources of waiting. For regressions estimate excess wait as current count times the difference in matched means. Failures and missing fields can bias latency downward. Avoid adding overlapping measurements, subtracting percentiles or joining events by timestamp. [Worker clocks](https://developers.cloudflare.com/workers/runtime-apis/performance/) advance on I/O, so zero milliseconds does not imply zero CPU cost. Server durations cap at one hour for the new events.
- **Verify.** State the window, component versions, evidence, competing explanation and next check. Reproduce with a relevant local fixture such as `tests/native-preview.test.mjs`, `tests/source-preview-reuse.test.mjs` or `tests/hosted-browser.test.mjs`. Repeat the same query after release. A faster local test alone does not demonstrate a production gain.

## Rollout and privacy

The [project Worker starter](../templates/hosted-source/project.wrangler.jsonc) includes the logging configuration. Check each script's [observability settings](https://developers.cloudflare.com/api/workers/legacy/scripts/settings/methods/get/) separately. Enable persistent application logs with query redaction, invocation logging off and tracing off. Confirm the retention period and cost with the operator. No additional logging is needed on the compute Worker for these build measurements. Existing deployments must configure their own coordinator. Custom source adapters can opt into preview events with `logSourcePerformance:true`. The Cloudflare source host enables them by default. Local services stay quiet by default.

On a disposable home, check one `list_branches` call, one authorized furniture edit and its native preview. Open the saved revision as a member, walk and leave the page. Verify the app receives the two summaries. On a source-backed fixture preview the same draft twice and compare preview requests with actual builds. Check that no performance payload contains home identifiers, URLs, poses, arguments or error text. Older diagnostics such as `preview_unavailable` can include identifiers. Restrict access to operational logs even when the query selects only aggregates.
