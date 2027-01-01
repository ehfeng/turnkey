# Multi-object room edits with Sol and Terra

Giving the agent the current room up front cut the median time to a recorded answer from **9.50 to 6.05 seconds**. Adding relative operations and a conditional save brought it to **5.82 seconds**, 39% below baseline. The extra gain was largest when the request actually saved changes. That path eliminated a separate trip back to the agent between checking and saving.

## What we measured

Each cell gives median **tool receipt / recorded answer**, in milliseconds. Both start at the beginning of the `begin` Node process and include loading the room. Receipt ends when the local runner has the last successful tool response, including a clearance refusal. Answer ends when the runner accepts the agent's one-sentence reply via `finish`. All 36 runs count.

| Group | Runs per workflow | Baseline | Preload | Prototype |
|---|---:|---:|---:|---:|
| All | 12 | 7202.5 / 9496 | 3826.5 / 6048.5 | 3510 / 5819 |
| Sol | 6 | 6659 / 9419 | 3458.5 / 5797.5 | 3489 / 5745 |
| Terra | 6 | 7382.5 / 9496 | 4221 / 6328.5 | 3561.5 / 5881 |
| Arrange and save | 4 | 8957.5 / 11288.5 | 5481.5 / 7801 | 3699 / 5819 |
| Diagonal move, blocked | 4 | 7056.5 / 9492.5 | 3826.5 / 6048.5 | 3548.5 / 5994 |
| Study without saving | 4 | 6588.5 / 8762 | 3209.5 / 5387.5 | 2995.5 / 5279 |

Matching within the same pass, model and request, preload beat baseline in 12/12 trials (median saving 3.47 s). The prototype also beat baseline in 12/12 (3.71 s). Compared with preload alone it won 9/12 (0.26 s). That incremental saving was 1.99 s for successful saves (4/4 faster), 0.055 s for blocked moves (2/4) and 0.196 s for previews (3/4). These are medians of paired differences.

| Median per run | Baseline | Preload | Prototype |
|---|---:|---:|---:|
| Agent commands between begin and finish | 3 | 1 | 1 |
| Project MCP calls, including preload | 4 | 2 | 2 |
| Sum of local handler times (ms) | 54.1 | 31 | 33.35 |
| Receipt to recorded answer (ms) | 2197 | 2178 | 2290 |
| Runner output (UTF-8 bytes) | 5122 | 3381 | 5375 |
| Agent command arguments (JSON bytes) | 461 | 464 | 480.5 |

The prototype returned more bytes than baseline and still finished sooner. Fewer agent turns look more promising here than shrinking the receipt. Handler calls can overlap. The remaining elapsed time includes agent work, scheduling, tool orchestration and Node restarts, so these data cannot isolate model inference time or predict a production latency split.

## Procedure

Each trial used a fresh low-reasoning-effort `gpt-6.2-sol` or `gpt-6.1-terra` participant, with up to three concurrent sessions. Each of two passes covered both models, all three requests and all three workflows. The [observations](complex-observations.jsonl) preserve the recorded order, 18 rows per pass. Every participant received the same brief launch instructions with a distinct trial ID. The [runner](complex.mjs) supplied the scenario and available commands. The host supplied project, branch, room, pinned revision and operation ID where required.

- **Baseline** uses `list_branches`, then one `read_room` command combining pinned `get_room_context` and `get_model_documentation` calls. The agent calculates absolute poses, calls `evaluate_project_edits`, compares clearances and uses `apply_project_edits` on the identical batch if appropriate.
- **Preload** uses the host SDK's `preloadRoomEdit` to include `get_room_edit_context` in the first response. The absolute editing and save steps stay the same.
- **Prototype** uses the same preload and `resumeRoomEdit` with ordered relative actions and pairwise clearances. The agent calls `apply_room_edit` for conditional saves or `evaluate_room_edit` for previews.

The [fixture](complex-fixture.mjs) seeds five measured pieces in an offset sunroom plus two untouched benches in another room. Each trial has an isolated SQLite database behind the [local project MCP handler](fixture.mjs). Expected poses and gap distances are specified independently.

| Request | Expected proposed gaps in mm | Expected result |
|---|---|---|
| Slide sofa toward table 45 cm, rotate bench +90°, bring chair 60 cm closer to bench | Sofa–table 1350, bench–chair 1800 | Save one revision, meeting minimums of 1250 and 1800 |
| Move chair diagonally 2.5 m and table 90 cm toward sofa | Chair–sofa 1300, table–sofa 900 | Decline both, second gap below 1000 |
| Rotate table +90°, slide bench 75 cm toward chair | Sofa–table 2100, bench–chair 1250 | Preview only |

## Correctness and limits

All 36 passed the runner's history, stored state, proposed pose, clearance and save decision checks. The 12 saves produced the intended changes together. The 12 refusals and 12 previews left the head unchanged.

**The strict scorer passed 27/36 runs.** Baseline passed 10/12, preload 9/12 and prototype 8/12. All nine failures were in `replyOK`, which requires the exact outcome code and exactly two millimetre quantities in order.

- Eight blocked requests gave both gaps correctly and explained the 1000 mm threshold as a third number. These were cx302, cx304, cx312, cx322, cx406, cx407, cx415 and cx417. This includes all four prototype refusals.
- In cx319 the agent recorded `unchanged` instead of `preview`. The sentence correctly reported the two hypothetical gaps and that nothing was saved.

Reviewing the actual sentences against the requests found the correct outcome and both gaps in **36/36**. The machine-label error still matters to a structured consumer. The raw scores are unchanged.

These are small, repeated synthetic tasks in one room. Timing excludes fixture setup, participant launch, production authentication and network transport, rendering and final chat display. The experiment did not exercise competing writers or large projects. Small differences between models and between the two preloaded paths on unsaved edits need more runs.

## Reproduce

From this directory with the repository dependencies installed, run the summary and the deterministic nine-case fixture check separately. The latter uses scripted actions and does not time agents.

```sh
node complex-summary.mjs
node --test complex-check.mjs
```

For a new run, select a fresh trial ID and set up the fixture, for example `node complex.mjs trial1 setup prototype arrange sol`. The last argument labels the participant. Select the actual model and low reasoning effort in the host. In a fresh session, instruct the participant to run `node complex.mjs trial1 begin`, follow the returned instructions using that same command prefix and ID one command at a time, and end with `finish` and the user reply. Keep the temporary directory consistent across invocations. Collect `node complex.mjs trial1 report` after the participant finishes.

Repeat for every workflow (`baseline`, `preload`, `prototype`), request (`arrange`, `diagonal`, `study`) and model (`sol`, `terra`) in each of two passes. Put the 36 reports in a separate JSONL file in pass order and pass its path to `node complex-summary.mjs`.
