# Where the time went in a room edit

**31 December 2026 · 20 trials with Sol and Terra · Hosted checks and writes, local prototype**

**The room can move in under a second when Turnkey can interpret the entire request.** Six explicit requests each changed three pieces and required two clearances. Each agent tried every request. All 12 proposals showed the correct new poses in **19–48 ms**. In 10 cases, Turnkey also showed a hosted check within one second. The two slower checks appeared at 1.23 s and 3.40 s. All 12 saved correctly.

| Prompt type | Trials | First change | Hosted check visible | Agent submitted | Saved badge |
|---|---:|---:|---:|---:|---:|
| Explicit, Sol | 6 | 27 ms | 608 ms | 2.42 s | 5.81 s |
| Explicit, Terra | 6 | 22 ms | 445 ms | 2.50 s | 7.32 s |
| Explicit, both | 12 | **24 ms** | **509 ms** | 2.46 s | 6.36 s |
| Conversational rephrasings | 4 | 3.05 s | 3.05 s | 2.47 s | 8.43 s |

All timings are medians from prompt delivery. **12 of 16 saved edits** appeared within a second across this deliberately chosen mix. It cannot estimate how often real conversations will match the parser. The other four trials correctly showed no change. Both agents deferred a missing distance for clarification, and both declined an edit that missed a minimum gap by 1 mm.

## What made it faster

The agent still needed about 2.46 seconds to submit its command. We moved that wait off the path to the first visible change. As the agent interpreted the same prompt independently, the host decoded the explicit moves, checked geometry and minimums from the preloaded revision, and sent a read-only check to Turnkey. Local preparation took a median **10 ms**. Chromium showed all three changed pieces with **Proposed · Checking**. The next frame labeled **Preview · Unsaved** followed hosted validation. The preview showed up a median **484 ms** earlier than that check within trials.

The biggest remaining wait for a confirmed result was the hosted write, **3.75 s** at the median on the explicit requests. It started after validation and agreement with the agent. The saved badge appeared at **6.36 s**, and the reply-gated comparison panel at **8.69 s**. These stages overlap, so their median durations do not add up to the median total.

**Where to focus next.** Expand coverage using unseen everyday requests before widening the shortcut. Two paraphrases of successful layouts fell back to the normal agent route every time. Separately trace write queuing and the relay after the response. Three of the 16 saves spent over 2.8 s between the connector returning and the client dispatching the saved view. The frame itself was inexpensive.

## Why a sub-second preview looked possible

The fastest of [30 earlier complex edits](input-observations.jsonl) took **2.74 seconds** to appear. Yet **27 of 30** reached a checked frame within a second of command submission, with a median wait of 620 ms after submission. For precise requests, Turnkey could calculate a candidate as soon as the prompt arrives while the agent interprets it independently.

| Median timing | Original request | Full room, JSON | Full room, short commands |
|---|---:|---:|---:|
| Prompt to command submission | 3.69 s | 3.74 s | 2.46 s |
| Share of first-frame wait spent getting the command | 87% | 86% | 85% |
| Hosted check call | 458 ms | 544 ms | 340 ms |
| Check returned to changed pixels, including relay | 73 ms | 71 ms | 75 ms |
| **Prompt to first checked layout** | **4.35 s** | **4.35 s** | **2.96 s** |

Each column covers six Sol and Terra trials. The [original study](hosted-observations.jsonl) repeated one request. The later columns cover three requests per model, each with three changes and two minimum gaps. Durations and shares were calculated per trial before taking medians.

Short commands reduced the median edit argument from 321 to 105 bytes. They beat JSON in [all 12 matched comparisons](input.md) across full and compact rooms. Compacting room data alone saved 23 ms at submission. The card took 17 ms to draw. The slowest hosted check took 1.86 s, making a clearly labeled local preview useful while verification runs.

## Why saving and replying still felt slow

In the original trials, the checked layout appeared at 4.35 s, the saved badge at 7.54 s and the panel waiting for the agent’s reply at 10.10 s. Showing the checked layout early saved a median **5.68 s** within trials. The hosted write took 3.01 s and the agent submitted its answer 2.53 s after the write returned.

In the later 30 trials, seven writes took **16.83–28.71 s**, including four with full context and short commands. Connector and scheduling delays are included. The cause remains unknown.

Timing began with a preloaded room and warm local Chromium card connected to a hosted test home. Submission includes model work, orchestration and command transport. Startup, production chat delivery and full 3D rendering were outside the test.

## What was verified

- Each fresh low-effort `gpt-6.2-sol` or `gpt-6.1-terra` session saw the original request, room and short command syntax. Agents did not receive the generated proposal. Three explicit requests came from the earlier study. Three were written independently and withheld from the parser author. All six used the same constrained pattern. The [parser](spec-parse.mjs) requires exact furniture IDs, whole-millimeter distances, signed rotations and two minimums. A missing detail, an unsupported clause or an ambiguous reference defers the whole request.
- The authenticated account and coordinator each reported 0.70.0. The local [session](spec-session.mjs) used Turnkey's typed batch evaluator for early checks. The relay used `evaluate_project_edits` and `apply_project_edits` on private test branches. The fixture supplied conditional save authorization. It did not test inferring permission from arbitrary chat. For compiled requests, the agent's actions and minimums had to match exactly. The relay compared the batch to fixture expectations, refreshed access, branch head and room facts before writing, and guarded the identical batch with the expected head and operation ID.
- [Frame timestamps](hosted-frames.mjs) require actual vacated and newly occupied furniture pixels and distinct badges. The four declined trials had byte-identical before and after screenshots. In a [separate stale snapshot drill](spec-evidence/stale.json), a proposal appeared at 30 ms. The hosted check rejected the old revision at 383 ms and the previous view reappeared at 463 ms without a write. A client must still refresh to get the latest layout.
- Independent reads verified all 16 saved branch heads, parents, operations, five furniture poses and both proposed gaps. The other four branches and main stayed at their starting revision. One reply, st708, said “both edits” although three pieces changed. Its command and two reported gaps were correct. The temporary home was archived. Nothing was deployed.

## Reproduce

Run `node spec-html.mjs` in this folder to rebuild the interactive report from [the observations](spec-observations.jsonl) and captured st702 frames. Open `dist/room-edit-report.html` at the repository root. Run `PLAYWRIGHT_MODULE=playwright-core node --test spec-*-check.mjs` with installed Chromium for local tests.

Follow the [hosted protocol](hosted.md#reproduce) with the complete synthetic revision state, including viewer and boards. Assign one fresh branch per participant and use the [case names](spec-cases.mjs) in the plan. Start `node spec-run.mjs DIR ID`. Use the existing `hosted-run.mjs` client for `begin`, `edit` and `finish` and its `check` and `write` bridge for the authenticated relay. Skip both calls on clarification and skip the write if either minimum fails. Run two lanes, each with its own browser. Append each report with `verified:true` only after checking the persisted result or unchanged branch. For the stale drill reuse a successful case's initial setup after the branch advances, run `node spec-stale.mjs DIR PREVIOUS_ID` and relay only the `stale` check. Supply `{stale:true,at}` only for a confirmed conflict with that branch and base. Verify no head change before archiving.
