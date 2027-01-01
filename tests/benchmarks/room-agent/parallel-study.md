# Which improvements work together for conversational room edits?

**Keep the room ready, refresh while the agent writes, and send one guarded batch.** Across 12 hosted trials, every refresh finished before the agent submitted its command. The shorter structured format gave a first checked change in **2.91 s** and a saved badge in **5.31 s**. Neither overlapping writes nor loading extra guidance showed a reliable shortcut to the final reply.

## Four investigations

| Question | Result | Recommendation |
|---|---|---|
| [Can we reuse the room?](warm-study.md) | Three local turns took 4 MCP calls with trusted freshness signals, down from 6. In the hosted test, parallel checks of access, room and editing capability took 458 ms at the median. | Start an authorized preload on unambiguous selection. Refresh or invalidate on scope, head, access or decision changes. |
| [Can agents submit less JSON?](tiny-study.md) | Switching from furniture IDs to room-specific letters with explicit rotations cut median submitted bytes from 120 to 64. Five of six matched previews arrived earlier. | Pilot on small rooms with stable mappings and show the expanded action. Retain a readable full-ID path. |
| [Can we parallelize the save?](dispatch-study.md) | Two overlapping write retries took 6.72 s together. A branch read started during a fresh save returned after the save in all six probes. | Batch the changes. Show the unsaved checked layout immediately and wait for a matching receipt to confirm. Trace the connector before further store work. |
| [Does guidance improve tool choice?](guide-study.md) | Sol and Terra each scored 8/8 with and without a short reminder on the [decision exercise](guide-results.jsonl). | Keep guidance for discovery and recovery. The exercise had no baseline errors to fix. It cannot show the effect on harder open-ended tasks. |

## Combined hosted trial

Fresh Sol and Terra agents at low reasoning effort each performed all three [requests](input-cases.mjs) in both formats. Every request moved three pieces, converted units and required two minimum gaps, one at exact equality. Only the command format and its instructions varied. To reduce competition for connector dispatch, trials ran one at a time, alternating models and reversing the initial format between models for each request.

| Median from warm request | Submit | Checked pixels | Saved pixels | Recorded reply |
|---|---:|---:|---:|---:|
| Full IDs in JSON arrays, 6 trials | 2.76 s | 3.23 s | 6.01 s | 8.27 s |
| Letter codes and marked rotations, 6 trials | 2.47 s | 2.91 s | 5.31 s | 8.11 s |
| Median gain within model and request | 0.35 s | 0.36 s | 0.39 s | 0.08 s |
| Faster matched trials | 5/6 | 5/6 | 4/6 | 3/6 |

The paired row takes differences before the median. Sol gained 402 ms to the first checked frame and 494 ms to reply. Terra gained 249 ms to the first frame but took 341 ms longer to reply. With only three pairs per model and variable connector times, treat this as evidence for earlier feedback. The final reply effect remains uncertain. None of the checked edits reached one second. Waiting for a sentence cost another 2.30 s after confirmation across the 12 trials.

**Where the overlap occurred.** Each participant already had a room based on an authorized revision. At prompt release the relay started `list_branches` with access, `get_room_context` and `get_model_documentation` concurrently. It required a matching editable head, the same room including decisions, the same service versions and the typed editing path before forwarding the proposal. All three reads finished a median 2.09 s before submission. Even the slowest refresh finished 1.01 s after prompt release. There was no additional waiting for refresh in this sample. Both arms used refresh, so no separate measured speedup can be added to the command improvement.

**What ran locally.** The existing session adapter translated validated JSON into real project operations. A warm local Chromium card verified the changed pixels for every piece, then the saved badge. The clock starts at release of the room and request, excludes initial room loading and agent startup, and ends at the submitted answer. This excludes production chat rendering and a full 3D scene. The separate local [cache experiment](warm-room.mjs) simulated live permission and decision version signals. A refresh at prompt time cannot by itself enforce a later decision change at commit.

**What ran remotely.** The authenticated 0.70.0 service evaluated every proposal and saved the identical batch on a fresh private branch with an exact-head guard and unique operation ID. All 12 commands matched on the first attempt. Independent readback verified every head, operation, parent and all five poses. The replies reported the correct gaps. Main stayed unchanged, and the synthetic home was archived. No new MCP schemas or client changes were deployed.

## Limits and next step

The tested format uses `"st",450` to move the sofa toward the table by 450 mm and `"@b",90` to turn the bench 90 degrees. A missing target can silently change a move into a rotation in the old positional format. With explicit rotation markers, 70 single-character deletions all failed validation. All 14 deliberately reversed move pairs remained syntactically valid. The independent answer key protected these trials, but a real host needs to show the direction and named objects and clarify ambiguity. This prototype requires two minimums and only covers toward moves and rotations.

In aggregate [Worker telemetry](../../../docs/performance.md) on 1 January 2027 UTC, the 18 write calls in the dispatch experiment (04:10:40.452–04:12:08.339) had a median public handler duration of 35 ms and a maximum of 125 ms. The 12 writes in the combined trial (04:12:18.049–04:14:51.362) had a median of 67 ms and a maximum of 83 ms, compared with a median connector call of 2.37 s. Both components reported 0.70.0 and sample interval 1. The second window also contained unrelated or extra reads. These are aggregate comparisons, without a per-request join. The service metrics cannot separate client scheduling, gateway checks or network transit.

The highest-value next instrument is a trace from client enqueue to gateway departure, Worker entry and response delivery with one opaque ID. In parallel test the compact form on rooms with repeated or similar names. Score wrong targets, clarifications and recovery along with speed. Keep showing checked layouts while the write runs.

## Reproduce

Run `node parallel-summary.mjs` in this directory for [hosted results](parallel-observations.jsonl) and routing scores, `node dispatch-summary.mjs` for the independent write probes, and `node --test parallel-check.mjs` for dataset checks. The four linked investigations provide their own local runners. To repeat with an authorized disposable fixture follow the [hosted protocol](hosted.md#reproduce) using `structured:true`, `progressive:true`, `contextMode:"full"`, `repeat:1` and `commandMode` of `tuples` or `tagged`. Use the same order as the UTC starts in the observations. When the runner publishes its start file, launch the refresh above and hold evaluation until it succeeds. Record individual read durations from refresh launch in `times` and launch and completion relative to the trial start. Record the [save timing fields](save-path.md#how-to-reproduce) after independently checking the saved state.
