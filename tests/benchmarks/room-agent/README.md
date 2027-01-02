# Consistent room edits with fewer tokens and model turns

Use **GPT-6.2 Sol at Medium** for new work. Start with the [room conversations](conversations.md) for paint, cabinets, fitting furniture, revisions and approvals. Run `node --test tests/room-conversations.test.mjs` from the project root. Select the model and effort in the host.

For the earlier single-request tasks see the [Sol benchmark](sol-study.md) and run `node sol-effort-check.mjs` from this directory.

## Earlier studies

The [original mixed benchmark](mixed-study.md) remains available via `node mixed-check.mjs --archive`. Earlier studies describe the participants used when the data was collected.

See the [0.72.0 client comparison](client-study.md) for the matched Sol and Terra trials, separate direct MCP measurements and the cost of resending history. Run `node client-summary.mjs` here to replay both workflows and compare the recorded counts.

Start with [the effort and quality study](effort.md). Measure correct outcomes and user corrections alongside total tokens and sequential agent decisions. Use the earlier timing studies to diagnose the experience, without a fixed latency target.

See the [four parallel investigations](parallel-study.md) for a combined hosted test of preloaded context and shorter commands, concurrent save probes and targeted guidance.

See [the hosted save investigation and structured command trials](save-path.md) for the difference between connector and service time, repeated writes, and how much shorter JSON saves from prompt to preview, confirmation and reply.

See [where the wait went](spec-report.md) for deterministic multi-piece edits, provisional and checked previews, conversational fallbacks and the stale-room test. Run `node spec-html.mjs` here to build the offline report with captured frames in `dist/room-edit-report.html` at the repository root.

See [the input and parallelism study](input.md) for the effects of room size, command format, concurrent reads, two simultaneous agents and a single-move shortcut on first visible change.

See [hosted first-visible measurements](hosted.md) for checked previews, confirmed saves and the reply-gated control.

See the [multi-object follow-up](complex.md) for timed tests of the host SDK, conditional saves, blocked edits and previews.

**31 December 2026 · Local study on Turnkey `188a24f` · No live home or deployment changes**

Give the agent the current room and let it express a relative change in one action. For the three requests here, that reduced the median time to a recorded answer from **9.04 to 4.29 seconds**. Both models got the correct result in every scored run. When the client had to fetch the room first, one combined lookup followed by that action took **5.65 seconds**.

## What to send

For “Move the oak bench 20 cm toward the elm bench. Save only if the gap stays at least 1.1 m,” the following is an illustrative version of the information used by the fastest agent. The host should supply these facts. People can keep using ordinary language.

```json
{
  "projectId": "hazel", "branch": "main", "revisionId": "<exact head>",
  "canEdit": true, "editPath": "typed", "roomId": "breezeway",
  "units": "room-local mm",
  "furniture": [
    {"id": "oak-bench", "xMm": 1000, "yMm": 1200, "yawDeg": 0},
    {"id": "elm-bench", "xMm": 3000, "yMm": 1200, "yawDeg": 0}
  ],
  "benchWidthDepthMm": [600, 400],
  "constraints": [], "relatedDecisions": []
}
```

Both benches share one asset in this fixture. In a real room associate dimensions, anchors and measurement coverage with each candidate. Add the selection, frame and camera direction where they disambiguate “that one” or “right.” For source drafts include the working copy, current version and **current draft pose**. Distinguish movable instances from built-ins, including the exact editable path when known. Include the status and version of the last strict report. Keep other rooms, history, textures and unrelated tool schemas available on demand.

**Proposed instruction for a production pilot**

> Use the supplied room for this revision or draft. Resolve the object, direction, amount and whether the user wants a trial or a save. Ask one focused question if the target or direction is ambiguous. Submit the change and the user's conditions together. Report the measured difference and whether it was saved, left unchanged or applied to a private draft. If a measurement is missing, say what remains unchecked. Never infer walkability from a picture or a static gap.

**Prototype action** · `shift oak-bench elm-bench 200 1100` means move the first bench 200 mm toward the second, with a minimum gap of 1,100 mm. The fixture checks the pinned head, calculates the direction, calls `evaluate_project_edits`, and applies the exact checked move only if the complete evaluation passes and the measured gap meets the threshold. The real project handlers still do the checks and save. This shorthand works only for aligned furniture and explicit conditional saves in this experiment. It is not an installed MCP tool.

**Suggested user-visible receipt** · “Saved. I moved the oak bench 20 cm closer. The gap went from 1.4 m to 1.2 m.” For a failed condition, “That move would leave 95 cm, below your 1 m minimum. I left the benches where they were.”

In a product, bind the action to the authenticated editor, selected design and inspected version. Make preview versus save explicit, default to no save, and use stable operation IDs for retries. Check current access, decisions and constraints on use. Reject stale references and request clarification where needed. A positive geometry check can still miss the user's requested minimum. Return both the measured gap and a separate save outcome. Source changes still require exact strict review before publication.

## Native edits with real local handlers

Two models, three cases and five workflows gave 30 scored trials. Each trial used a fresh GPT-6.2 Sol or GPT-6.1 Terra subagent at low reasoning effort and a new SQLite project. The fixture runs real Turnkey project MCP requests through a local command wrapper. The client knows the project, room and branch in every trial. There are three cases per model per row, six per row overall.

| Context and action | Agent tool steps¹ | Sol answer | Terra answer | Pooled answer | Decisive tool result |
| --- | ---: | ---: | ---: | ---: | ---: |
| Look up branch, read room and docs, check, save if allowed | 3–4 | 10.06 s | 8.97 s | 9.04 s | 7.16 s |
| Same full records supplied up front, check then save | 1–2 | 6.68 s | 5.46 s | 6.07 s | 4.43 s |
| Compact room supplied up front, check then save | 1–2 | 7.00 s | 5.40 s | 5.70 s | 3.87 s |
| Fetch compact room once, then guarded move | 2 | 5.51 s | 5.78 s | 5.65 s | 3.70 s |
| Compact room supplied up front, guarded move | 1 | 4.29 s | 3.59 s | 4.29 s | 1.95 s |

¹ Steps count agent requests after receiving the task and before submitting the answer. A single step can call multiple handlers. Room and documentation reads run together. Each time column is a separate median.

- **Remove discovery turns first.** Preloading the same full records was faster in all six matched model/request comparisons. Median paired saving was 3.62 s. The two flows differed by just 75 total output bytes per pair. They exposed the same edit instructions and room data.
- **Shorter input had mixed results.** Initial content dropped from 4,117 to 909 median bytes. Compact input beat full input in only two of six pairs. The median within-pair change was 0.18 s slower. That can coexist with a lower pooled median because the middle observations differ. Favor clarity and relevant facts over a fixed size budget.
- **Let the service do the geometry.** With compact input in both conditions, one move improved five of six pairs, including all four saves. Median paired saving was 1.83 s. It combined the arithmetic, measurement and conditional save. A no-save request already required only one check.
- **Return the result directly where possible.** The fastest workflow produced a decisive result in 1.95 s at the median. Showing the receipt immediately could avoid a further model response for routine confirmations. We did not test a chat client displaying receipts. Keep the agent available for explanation, ambiguity and failed conditions.

The [actual requests](run.mjs) cover a move with room to spare, a move in the opposite direction leaving 950 mm against a 1,000 mm minimum, and a move leaving exactly 1,050 mm against a 1,050 mm minimum. We checked both object poses, the requested target, gap and answer, the branch parent or lack of a write, and the supplied threshold for guarded moves. All 20 requested qualifying moves saved. All 10 below-threshold trials preserved the branch. One agent read the harness containing expected answers. Its run, tke121, is marked excluded in the observations and was replaced by tke125.

## Source-backed room decisions

Six independent requests involved the current draft versus a stale pose, strict review after a stale report, ambiguous benches, unsupported walkability, editing a built-in finish, and an ambiguous camera-relative direction. Each model answered two batches per format. These were **planning questions only**. No source files were edited or compiled. All 96 decisions matched the grader across 16 batches, including the clarification and uncertainty cases.

| Six-request batch | Input bytes | Answer bytes | Median batch time |
| --- | ---: | ---: | ---: |
| Full records, named JSON fields | 4,165 | 474 | 4.59 s |
| Compact records, named JSON fields | 2,401 | 474 | 4.36 s |
| Compact records, same five fields in fixed order | 2,439 | 228 | 3.30 s |
| Compact records, action-specific arguments | 2,302 | 155 | 3.05 s |

The fixed-order comparison preserves field definitions and changes only the requested encoding. It offers stronger evidence for reducing repetitive output than the last row, whose instructions also hinted which tools apply to two cases. Prefer small, named action arguments in production and fill in known fields in code. Repeating IDs, null fields and full records consumed time in this batch. One real chat message could behave differently.

## Interpretation and next test

Timers run from the local harness returning the task to recording a normalized answer, before final chat prose. The decisive result is the successful save response or the evaluation showing why no save is needed. The measurements include agent scheduling, model turns, tool transport and launching Node for each step. They exclude agent launch, creating the initial packet, production services, rendering and user-visible chat delivery. Local handler durations can overlap. Subtracting them would give a misleading model-time estimate. We measured UTF-8 payload bytes. Model token counts were unavailable.

The study interleaved models and workflows with up to three participants running concurrently. The on-demand lookup and fixed-order output trials were follow-ups. There was one native trial per model, case and workflow. The examples were small and aligned, the branch was writable and no live permissions were exercised. Timing differences cannot rank models reliably or establish a production percentage. The agents knew the prescribed tool protocol. They did not choose freely from the entire catalog. Several participants requested harness provenance before timing began.

**First product experiment.** Supply the last authorized room snapshot with the previous edit receipt. On a cold start combine the branch, edit path, relevant decisions, object IDs and current poses in one read. Offer a narrow relative move with explicit conditions. On a disposable deployment, interleave with the current workflow across rotated rooms, large catalogs, changed selections, unknown envelopes, multiple editors, stale versions, source drafts and finish edits. Measure from user send through first accurate result and final answer, including context preparation, failed calls and retries. Compare correct saves, avoided wrong writes and questions asked. Stop rollout on an unauthorized or stale write. Check packaged tool discovery, schemas and the app, coordinator and compute versions separately.

This design follows [OpenAI’s guidance on measuring latency across requests and reducing sequential work](https://developers.openai.com/api/docs/guides/latency-optimization). The targeted context and outcome checks draw on Anthropic’s [tool design guidance](https://www.anthropic.com/research/writing-tools-for-agents) and [agent evaluation methods](https://www.anthropic.com/research/demystifying-evals-for-ai-agents). The timings above come from these local experiments.

## Reproduce

Run in `tests/benchmarks/room-agent` after installing the repository dependencies. [Observations](observations.jsonl) include all recorded samples and the exclusion. The [summary](summarize.mjs) and [checks](check.mjs) run without a model.

```sh
node summarize.mjs
node --test check.mjs
node run.mjs example01 setup compact oak sol
node run.mjs example01 begin
```

For a timed trial give a fresh agent only the `begin` command and the instruction to use one command per step, replacing `begin` as directed. Tell it to end with `finish saved GAP_MM` or `finish unchanged GAP_MM` using the measured candidate gap. Keep the code, answer key and previous results out of its context. Then run `node run.mjs example01 report`. Use a different ID for every trial. The model argument labels a run. Select the real model and effort in the agent host.

The edit runner accepts `lookup`, `full`, `compact`, `bundle` or `intent` with `oak`, `ash` or `birch`. The [routing runner](route-run.mjs) uses `node route-run.mjs example02 setup compact sol`, then `begin`, `answer '<JSON>'` and `report` with that ID. Its formats are `full`, `compact`, `tuples` and `terse`. For repeated runs use a dedicated temporary directory via `TMPDIR` and keep it identical across each trial’s commands. Use synthetic inputs only.
