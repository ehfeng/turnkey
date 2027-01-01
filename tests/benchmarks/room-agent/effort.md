# How much work does a correct edit take?

**Measure first-pass correctness and user effort. Optimize tokens and sequential model decisions subject to preserving both.** Keep the elapsed time to checked feedback and confirmation as product diagnostics. Provider variation makes them noisy, while the host still controls discovery calls, batching and when the result becomes visible. There is no fixed time target.

## How to compare changes

- **Correct result on the first request.** Check intended objects, directions, poses, units, constraints, save versus preview, and an accurate acknowledgment. Inspect unrelated changes. For blocked or ambiguous requests, the right outcome may be an unchanged room or a focused question. Score these separately from completed saves. Flag an unintended write even when the average improves.
- **User effort.** Count avoidable clarifications, correction requests and reversals due to mistakes. A preference change is a separate event. The current fixtures do not measure real user acceptance.
- **Agent effort.** Across a fixed representative mix of tasks, count total input and output tokens and sequential model decisions, including retries and failed paths. Divide by correctly resolved requests and also show the success rate. Track cached input separately when actual usage data is available. Report tool calls separately from model decisions. Three parallel reads by the host may require no model decision.
- **Experience.** Compare distributions of first checked feedback and final confirmation on matched providers, clients and tasks. If a cheaper workflow makes users wait longer or creates more corrections, investigate before adopting it.

## Findings from the existing traces

In the [36 complex local trials](complex.md), each workflow saw the same 12 requests. A task output is an agent tool submission or the recorded answer, excluding the test harness. For these workflows each tool submission was sequential. Counts do not establish the number of provider requests.

| Workflow | Agent tool submissions | Answers | Total task outputs | Verified edit outcomes | Strict answers |
|---|---:|---:|---:|---:|---:|
| Agent discovers scope and checks the edit | 40 | 12 | 52 | 12/12 | 10/12 |
| Preloaded scope | 16 | 12 | 28 | 12/12 | 9/12 |
| Preload and guarded operation | 12 | 12 | 24 | 12/12 | 8/12 |

Preloading removed most of the avoidable decisions. All layouts, guards and histories passed. Eight strict misses across workflows included an extra threshold, and one preview carried an incorrect machine-readable outcome. Keep answer accuracy and edit accuracy separate.

### Count the whole exchange

We retokenized [62 prior payloads](effort-counts.jsonl) and measured eight new proposals. The table shows selected groups with the same two models and three successful requests each. Medians are per field. The last column is the median of row totals.

| Study and format | Request, room and instructions | Command | Result to agent | Agent answer | Total |
|---|---:|---:|---:|---:|---:|
| [Input](input.md), full room, named JSON | 872 | 97 | 1,047.5 | 28.5 | 2,045.5 |
| Input, compact room, same JSON | 522 | 97 | 1,047.5 | 27.5 | 1,693 |
| [Save](save-path.md), full room, short field names | 863 | 72 | 109 | 28.5 | 1,069 |
| [Parallel](parallel-study.md), full IDs in arrays | 851 | 46 | 109 | 28 | 1,031.5 |
| Parallel, letter codes with a legend | 888 | 30 | 109 | 27 | 1,052 |
| Local prototype, compact room, short field names, client confirmation | 490 | 72 | 0 | 0 | 562 |

The letter codes cost 120 extra tokens in total over six pairs despite smaller commands. The earlier full result included the room again. The later save study sent the agent a filtered receipt. The two studies also differ in instructions and operation format. Their difference in totals cannot be attributed to receipt size alone.

### Can the host finish a straightforward edit?

Fresh Sol and Terra participants each returned one [structured proposal](effort-submissions.jsonl) for the three saves and a fourth case that misses a minimum by 1 mm. The [packet](effort-packet.mjs) uses readable IDs and shared columns for the same measured geometry. The trusted host keeps full state and binds the revision and action mode. All eight submissions matched the independent keys on the first attempt. Each ran against the local MCP handler on an independent in-memory fixture. The [confirmation prototype](receipt-only.mjs) checked persisted results and rendered both gaps in order. All six saves and two blocks passed. The blocked requests used 559 tokens each.

Compared with the earlier six short-field saves, the local prototype used 562 vs 1,069 median visible tokens and one task output instead of two. This compares a bundle of changes on equivalent requests across separate studies. It assumes a client that can deliver its own final receipt. The host still checks the full result. A chat client requiring model narration will incur a result and reply. This benchmark cannot establish a production savings rate.

Only four explicit conditional-save fixtures are supported. The independent answer key is a test oracle. A real system must validate against the authorized intent, preserve the complete evidence for follow-ups and fall back to normal handling on ambiguity, missing measurements, warnings, uncertain outcomes or changed scope. Do not suppress an error or a necessary clarification to save a turn.

## Counting method and reproduction

Each task payload is counted once with `o200k_base` from `js-tiktoken@1.0.21`, a fixed comparison encoding. Count the serialized prompt, exact submitted JSON or argument, serialized result delivered to the agent, and recorded answer. Zero result and answer tokens indicate client rendering. Exclude orchestration instructions outside the task, CLI wrappers, hidden reasoning, implicit tool catalogs, repeated history and provider caching. These are comparable payload counts. Actual usage and charges require provider telemetry.

From this directory run `node effort-summary.mjs` and `node turn-counts.mjs` for the recorded data. Run `node --test effort-check.mjs receipt-only-check.mjs` for integrity and outcome checks. To recount the new proposals with no changes to application dependencies, install `js-tiktoken@1.0.21` into a temporary directory and use `NODE_PATH=/path/to/temp/node_modules node effort-count.mjs`. With three additional directory arguments in input, save, parallel order, the script reads original private trial files and emits the full count dataset. Only counts and synthetic proposals are retained here. The prior raw transcripts are outside the repository.
