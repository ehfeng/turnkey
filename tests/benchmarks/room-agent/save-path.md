# Faster structured room edits and the hosted save delay

**For the first visible change, give the agent the current room and a short structured command. For earlier confirmation, trace the write before it reaches Turnkey.** Sol and Terra were faster to submit the shorter JSON in every matched trial. Adding a worked example or the entire design skill to the same short format produced no consistent speedup.

## What to preload

1. When the user opens the room, prepare an authorized [room edit session](../../../docs/project-api.md) tied to the current user, branch, revision or draft version. Include readable furniture IDs, selection, poses, measured dimensions, units, constraints, decisions and edit permissions. Refresh when any of them change. In [earlier local trials](complex.md), removing a separate discovery turn saved 3.47 s on matched complex requests. [Shrinking an already loaded room](input.md) saved just 23 ms to submit.
2. Give the agent a short description of the available actions and units. Keep the scope, pinned version, permission checks, requested preview or save mode and retry ID in the host. Have the agent specify every move, rotation and minimum. Give it the [full Turnkey skill](../../../skills/turnkey-design/SKILL.md) for discovery, unusual tasks and recovery.
3. Show a checked, clearly unsaved preview while the write runs. Change its badge only after the matching receipt. The median wait from the saved badge to the agent's sentence was 2.34 s. The user can already see the outcome during that time.

A candidate instruction for an integrated editor is below. Give the agent the actual schema that the host supports.

> Use the supplied current room. Resolve targets and directions, convert distances to whole millimeters and rotations to signed degrees, and send one ordered batch with every requested minimum. Clarify ambiguity before editing. Preview unless the user requested a save. Report the measured gaps and the confirmed outcome.

### Does an extra skill help after that?

In [18 local trials](seed-observations.jsonl) the tools and tuple format were fixed. Each condition included the same 482-byte task and command instructions before the timed request. Each new participant then got the same full synthetic room and one of the three requests. All 18 first attempts matched the independent answer key. Medians below run from receiving the request and room to submitting the command. Loading the seed, remote checks, writes and replies are outside this clock.

| Preloaded material | Sol | Terra | Both | Faster than basic in matched trials |
|---|---:|---:|---:|---:|
| Basic command instructions | 2.60 s | 2.72 s | 2.62 s | — |
| Plus a focused reminder and one example with different IDs | 2.64 s | 2.52 s | 2.62 s | 2/6, one tie |
| Plus the existing `turnkey-design` skill instead | 2.62 s | 2.83 s | 2.75 s | 3/6 |

The [runner](seed-run.mjs) supplied text in advance. This tests guidance for already identified, authorized edits. It cannot measure skill discovery, prompt cache hits or whether guidance prevents a wrong tool choice in a broad catalog. Each model did each condition once per request. The Sol skill participant on `aisles` inspected the harness before timing and could see the example. Its original 2.618 s is included. A diagnostic repeat with the same exposure took 3.112 s. Dropping that pair leaves the skill ahead in two of five. These small differences do not establish that the skill slows agents.

## Sol and Terra on a hosted project

A private [synthetic home](hosted-fixture.mjs) on Turnkey 0.70.0 supplied the base for fresh branches. Sol and Terra each tried three [requests](input-cases.mjs) in three formats. Each request required two translations, a rotation, unit conversions and two minimum clearances. One gap landed exactly on its limit. These are group medians over six trials per row, in seconds from handing the preloaded room and request to a fresh agent. Bytes measure the submitted JSON.

| Structured input | Bytes | Submit | First checked change | Saved badge | Agent reply |
|---|---:|---:|---:|---:|---:|
| Full action names | 321 | 3.65 | 4.16 | 7.15 | 9.48 |
| Short named fields | 195 | 3.17 | 3.69 | 6.58 | 8.91 |
| Positional arrays | 120 | 2.74 | 3.51 | 7.01 | 9.44 |

Pairing the **same model and request** gives the following median savings against full action names. The number in parentheses is the count of faster trials. Paired medians and differences of group medians answer different questions.

| Format | Submit | First checked change | Saved badge | Agent reply |
|---|---:|---:|---:|---:|
| Short named fields | 0.51 s (6/6) | 0.42 s (5/6) | 0.20 s (4/6) | 0.49 s (4/6) |
| Positional arrays | 0.96 s (6/6) | 0.84 s (5/6) | 0.70 s (4/6) | 0.53 s (4/6) |

The shortest form saved Sol 0.82 s and Terra 1.02 s to submit on matched requests. On the same basis Sol's reply was 0.49 s earlier and Terra's was 0.88 s earlier. Connector variability matters. The overall reply medians for full fields and arrays differed by only 36 ms. There is stronger evidence for quicker submission than for a repeatable improvement in the final response.

**Why prioritize submission?** Time to submit accounted for a median 89% of the wait to the first checked frame with full names and 79% with arrays. That includes orchestration and the command wrapper. Across all 18 trials the hosted check took 447 ms, the interval from check return to changed pixels took 76 ms, and just 18 ms of that interval followed card dispatch. Drawing a cheaper version of this card would save little.

### What the commands look like

The two shorter [prototype schemas](save-commands.mjs) express the same exact request with readable IDs. In the second form an action with two entries rotates a piece and three entries move it toward a target.

```json
{"do":[{"move":"sofa","to":"table","mm":450},{"turn":"bench","deg":90},{"move":"chair","to":"bench","mm":600}],"gaps":[{"a":"sofa","b":"table","min":1250},{"a":"bench","b":"chair","min":1800}]}
```

```json
{"do":[["sofa","table",450],["bench",90],["chair","bench",600]],"gaps":[["sofa","table",1250],["bench","chair",1800]]}
```

The formats and their instructions vary together. Agents submitted JSON via a local wrapper. The adapter validated and expanded it into the same canonical actions, then sent real authenticated `evaluate_project_edits` and, on a pass, `apply_project_edits` with the exact checked batch and pinned head. Neither schema was registered in the production catalog. Before rollout test client support for tuple validation, ambiguous requests, missing evidence and less familiar edits. Keep the named form available where positional arguments are hard to validate.

### Measurement and correctness

- Fresh GPT-6.2 Sol and GPT-6.1 Terra participants at low reasoning effort worked in parallel on separate branches. [The runner](hosted-run.mjs) checked the input against the independent key. The [frame meter](hosted-frames.mjs) verified vacated and occupied pixels for all three pieces and separate preview and saved badges in warm local Chromium. The reply time ends when the agent submits its sentence. Agent startup, initial preload, a production chat UI and full 3D rendering are outside the measurement.
- All 18 scored saves matched on their first submission. Both agents correctly reported the gaps. In two additional [blocked trials](spec-holdout.mjs) a 1,250 mm gap missed the 1,251 mm minimum. Both agents reported no save. Neither the pixels nor the branch changed. Readback verified all five poses, ancestry, operation and branch head for every write. Main stayed at the seed and the temporary home was archived.
- [Raw rows](save-observations.jsonl) retain two interrupted trials, `sv801` and `sv802`. The relay paused for 99–101 s **after** the connector returned. Their replacements `sv821` and `sv822` used fresh branches and agents. The service analysis includes all 20 writes. The 18 scored trials include the 17.79 s and 24.16 s write calls and an additional 2.36 s relay delay before the preview on `sv815`.

## Where the hosted save time went

**Fresh writes still took seconds even when Turnkey spent only milliseconds handling them.** The earlier 3.745 s was the median connector call for 12 explicit requests. Across all [16 saves in that study](spec-observations.jsonl), the connector took 62.174 s in total. The public handler recorded 0.650 s. That is about 1% of aggregate call time if the groups match.

### Fresh writes, retries and read-only controls

In [eight serial controls](save-controls.jsonl) the median time to save was **2.86 s**. Retrying exactly the same write returned exactly the same receipt in **3.16 s**. Reading that receipt took **0.55 s**. The retry created no revision and did not need a new native preview. Every retry was slower than the corresponding lookup. A one-piece save took 3.04 s and a three-piece save took 2.78 s at the median, four trials each. Extra pieces and the work of committing a revision cannot explain the recurring delay.

| UTC on 1 January 2027 | Connector write calls | Sum at connector | Sum in public handler | Handler median / max | Native publishes / median |
|---|---:|---:|---:|---:|---:|
| Serial controls, 03:50:46.491–03:51:48.595 | 16 | 48.750 s | 0.651 s | 38 / 68 ms | 8 / 299 ms |
| Agent trials, 03:52:26.419–03:58:42.364 | 20 | 101.066 s | 0.979 s | 44 / 67 ms | 20 / 324 ms |

The control window includes eight new writes and eight retries. The public account handler recorded eight receipt lookups at 28 ms median. The agent window includes 22 evaluations at 41 ms median. Across the 18 scored saves the connector write took 2.82 s, and the saved badge appeared 67 ms after the result returned at the median. The service timestamps below give directional evidence that most of the wait occurred **before the service processed the write**.

| Trial | Connector start UTC | Revision created UTC | Connector return UTC | Elapsed |
|---|---:|---:|---:|---:|
| sv816 | 03:56:35.321 | 03:56:59.401 | 03:56:59.478 | 24.157 s |
| sv817 | 03:56:56.960 | 03:56:59.638 | 03:56:59.707 | 2.747 s |
| sv815 | 03:57:23.220 | 03:57:40.949 | 03:57:41.014 | 17.794 s |
| sv818 | 03:57:37.780 | 03:57:40.731 | 03:57:40.801 | 3.021 s |

Separate aggregate queries found zero save events from 03:56:35.321 to 03:56:59.000, then two in the following second. From 03:57:23.220 to 03:57:40.500 there were also zero, then two in the following second. Both slow writes finished within 230 ms of another branch's faster write. This clustering warrants looking at the connector queue. Two pairs cannot establish why they arrived together.

The median difference from the revision's `createdAt` to the parsed reply was 63 ms for serial controls and 69 ms for the scored agents. The [store](../../../server/project-store.mjs) assigns this timestamp before durable acknowledgment. Comparing the client and server clocks assumes aligned UTC. Time synchronization was not independently measured. Same-clock connector durations, retries and handler durations support the conclusion independently.

**Next trace.** Record monotonic intervals for client queueing, any authorization or policy processing, gateway dispatch, the first response byte and delivery to the caller. Compare a fresh write, an identical retry and a receipt lookup with an opaque trace ID and no design content. The current evidence cannot distinguish those steps. Keep authorization, exact-head checks and idempotency intact.

In a [local control](save-local.mjs), 128 in-process saves across zero or 32 sibling branches and zero or 32 prior edits gave 0.34–0.36 ms medians. That checks for gross CPU or history costs in this small synthetic fixture. It uses memory-backed SQLite and fixture grants, excluding hosting, authentication transport, preview publication and durable storage latency.

## Matching historical windows

Both windows are on 31 December 2026 UTC. The account Worker and project coordinator each emitted version 0.70.0 with sample interval 1. Times are milliseconds. Parentheses show the maximum. Measurement groups overlap.

| Experiment and UTC interval | Saves | Connector median (max) | Public handler median (max) | Background preview median (max) |
|---|---:|---:|---:|---:|
| [Input formats](input-observations.jsonl), 15:52:05–15:58:05 | 30 | 3,078 (28,708) | 35 (84) | 259 (389) |
| [Speculative previews](spec-observations.jsonl), 16:41:55–16:45:40 | 16 | 3,515 (6,820) | 40 (49) | 256 (371) |

Seven input-format writes exceeded 16 seconds at the connector. No measured public save handler exceeded 84 ms in either window. In the input-format window the calls summed to 226.165 s at the connector and 1.208 s in Turnkey. Counts of successful hosted evaluations also matched the trials, 30 and 18 respectively, with public handler medians of 23 and 27 ms.

## What each clock includes

- The relay's `writeMs` runs from immediately before invoking the authenticated connector through its parsed response. It excludes waiting for the agent to produce its command and the later relay to the UI.
- The [public MCP timer](../../../server/mcp-usage.mjs) surrounds the external request handler through response creation. It includes forwarding, access and execution. It cannot see time spent reaching that handler or delivering the result back to the client.
- After authorization, the [edit timer](../../../server/project-api.mjs) surrounds the [store operation](../../../server/project-store.mjs), including validation, receipt and revision work. In both windows the coordinator reported 0 ms at this resolution. The Worker clock advances on I/O, so this does not establish zero CPU time.
- The store queues branch notification after committing. The [coordinator](../../../server/project-coordinator.mjs) starts the [native preview](../../../server/project-native-preview.mjs) with `waitUntil`. Synchronous preparation can contribute, but the response does not wait for scene and manifest uploads to finish.

## How to reproduce

From this directory, run `node save-summary.mjs` for matched and pooled results, `node seed-run.mjs summary` for the preload trials and `node save-local.mjs` for the in-process comparison. `node --test save-commands-check.mjs` checks the three formats and invalid inputs.

- For the local seed test use a fresh directory. Give each fresh participant `node seed-run.mjs DIR ID seed` for one Sol ID in p901–p903, p907–p909 or p913–p915. Run `begin` in the same session to start the clock and `edit 'JSON'` to stop it. Use `node seed-run.mjs DIR collect` to emit reports. The order rotates across conditions. The seed text is loaded once. Use the same tool wrapper across arms.
- For hosted runs follow the [hosted protocol](hosted.md#reproduce) with a fresh branch per row. Set `structured:true`, `contextMode:"full"`, `repeat:1`, one of `verbose`, `compact` or `tuples` for `commandMode`, and `progressive:true` for the three saving scenarios. Include a separate `blocked` case for each model with tuples and no write. Record the UTC start from the locally shared timer. Calculate `afterCreatedMs` as the connector return time minus the revision timestamp and `toCreatedMs` as write duration minus that interval. Check all branch heads and final poses before setting `verified`.
- For each serial control evaluate the candidate, write once, retry with the same arguments and retrieve the operation receipt. Alternate the order of the last two calls. Read back the saved revision, poses, operation and sole parent, and verify the branch still points there. Alternate single-sofa and full `arrange` in the order 1, 3, 3, 1 twice.

Use the [read-only aggregate query](../../../docs/performance.md) in each window. Group successful `mcp_tool_call` by version, scope and tool, selecting account `apply_project_edits` and `evaluate_project_edits`. On the coordinator, check `project_edit` with operation `apply_project_edits` and `native_preview` at stage `publish`. Query count, sum, median and max of `durationMs`. For the earlier studies count verified, non-excluded writes. For the new agent window include both interrupted observations because their connector calls finished. The account Worker and coordinator again reported 0.70.0 with sample interval 1.

Worker metrics omit home and operation IDs. Matching counts, scope, versions and windows support a group comparison only. Unrelated calls could share a window. Sums measure aggregate work across requests, some of which ran concurrently. No individual events were joined or percentiles subtracted.
