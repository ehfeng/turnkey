# When does the furniture move on screen?

**31 December 2026 · 18 timed agent trials · One private synthetic hosted home**

For a multi-object save, showing Turnkey’s checked layout immediately gave the first visible change at **4.35 s**. The same card switched from **Preview · Unsaved** to **Saved** at **7.54 s**. Waiting for the agent’s sentence showed the furniture at **10.10 s**. The median within-trial gain was **5.68 s** for the preview and **2.47 s** for seeing the confirmed save.

In the simpler flow that shows only confirmed saves, sending the result straight to the card saved **2.34 s**. Keep the one-call path available. An extra check makes sense when a client can show a visibly unsaved preview while a slower write completes.

## Measurements

Each row is a separate cohort. Medians are in seconds from handing the agent a request and preloaded room. The last column takes the median of the differences between the two panels in each trial.

| What the first panel shows | Agent | n | First change | Saved badge | Reply-gated panel | Earlier by |
|---|---|---:|---:|---:|---:|---:|
| What-if only | Sol | 3 | 3.76 | — | 6.31 | 2.50 |
| What-if only | Terra | 3 | 4.69 | — | 6.90 | 2.22 |
| What-if only | Both | 6 | 3.96 | — | 6.33 | 2.36 |
| Confirmed save | Sol | 3 | 8.84 | 8.84 | 11.10 | 2.35 |
| Confirmed save | Terra | 3 | 8.83 | 8.83 | 11.89 | 2.33 |
| Confirmed save | Both | 6 | 8.83 | 8.83 | 11.17 | 2.34 |
| Checked preview then confirmation | Sol | 3 | 4.31 | 7.49 | 10.17 | 5.87 |
| Checked preview then confirmation | Terra | 3 | 4.39 | 7.74 | 10.03 | 5.50 |
| Checked preview then confirmation | Both | 6 | 4.35 | 7.54 | 10.10 | 5.68 |

In the final six trials the median time until the agent submitted the edit was 3.69 s. The hosted check returned at 4.27 s. From the connector returning that check to a verified new frame took **73 ms** including the local relay. The median from dispatching the result to the inline card to that frame was **21 ms**. The separate write call took 3.01 s at the median. The later cohort happened to have faster writes. Only compare the two panels **within** the same run to measure the effect of changing display timing.

## What ran where

- **Hosted.** The authenticated account MCP and project coordinator both reported 0.70.0. We initialized a new private [synthetic home](hosted-fixture.mjs), read its revision, room, access and edit path, and created a fresh branch for each save. Turnkey evaluated every candidate with `evaluate_project_edits`. Every write used `apply_project_edits` with the identical evaluated batch, operation ID and exact head guard. Independent revision reads verified all five poses, parent, operation and returned branch head on all 12 saves. Main remained at the seed. The home was archived after verification.
- **Prototype client.** The production catalog lacked the new high-level tools. The [runner](hosted-run.mjs) used the local prototype's room projection, action resolver and minimum checks to adapt the hosted calls. For early previews it used `room.applyWithPreview` with that adapter. The host bound the requested mode, scope and retry ID. The dashboard ran in local headless Chromium with the actual [room edit card](../../../shared/room-edit-card.mjs) in two script-only iframes. No production rollout, hosted card rendering, ChatGPT UI timing or full 3D render was involved.
- **Agents.** Fresh `gpt-6.2-sol` and `gpt-6.1-terra` sessions at low reasoning effort each received one of the [same requests](complex-fixture.mjs) used in the local study. They supplied the ordered moves, rotation and both clearance pairs, plus any minimums. The host forwarded checks and saves automatically without returning to the model. Agents received the final receipt and submitted a natural-language answer.
- **Timing.** Both panels began on the same current layout. One received results as they arrived. The other received the identical final result when the agent submitted its sentence. The [frame meter](hosted-frames.mjs) used Chromium screencast swap timestamps and PNG pixels to verify both newly occupied and vacated regions for **every changed piece**, plus expected poses. In two-phase trials it also checked the unsaved and saved badges on distinct frames. Timing includes model turns, wrapper launches after the request, connector transport, service calls and browser presentation. It excludes agent startup, fetching the initial room, warming the card and browser, sending a user message through a real chat client and displaying the final text there.

## Correctness and limits

All 18 included trials showed the expected furniture and both measured gaps before the reply-gated panel. The 12 three-piece saves met both guards at 1,350 and 1,800 mm. The six unsaved previews reported 2,100 and 1,250 mm without moving the branch. One extra preview, fv502, had two participant starts sharing one timer after a wrapper timeout. The [raw observations](hosted-observations.jsonl) preserve it as excluded and fv513 replaces it. The runner now rejects a second start. The pause in fv509 while the agent checked whether to proceed is included.

These small samples answer a display-timing question on warm native plans. The control models a client waiting for the answer. They cannot establish production chat latency, a definitive speed ranking of the models, or interactive 3D performance. The pilot used successful edits and valid previews. Separate regression tests cover stale or blocked writes, mismatched revisions, read-only users, unavailable contexts and lost replies.

## Reproduce

From this directory use `node hosted-summary.mjs` to audit the recorded rows and recompute medians. Run `PLAYWRIGHT_MODULE=playwright-core node --test hosted-frames-check.mjs ../../room-edit-card.test.mjs` with installed Chromium to check rendering independently of network or agent speed.

For new hosted trials use the following protocol with an authenticated test runner. Keep the working directory private and leave credentials with the connector.

1. Check `hostedFixture()` using `evaluate_project_edits` on a new empty home and initialize that state. Read `get_project_revision`, `get_room_context` and `get_model_documentation` at the initial head. Create one branch per save. Write `setup.json` into a fresh absolute directory with `revision` (only id, projectId and model, design, catalog in state), `branches` from `list_branches` with access, `decisions` from the room's relatedDecisions, `editPath` and a `plan` array. Each row has `id`, `model:"sol"`, `scenario` (study or arrange), `branch` (main only for study) and optional `progressive:true` for an early unsaved preview on arrange.
2. Start `node hosted-run.mjs DIR ID measure`. The authenticated relay waits on `node hosted-run.mjs DIR ID check` for the evaluation JSON. After an approved passing evaluation it waits on `node hosted-run.mjs DIR ID write` for save JSON on arrange trials. Verify the fixture ID, assigned branch, pinned revision, allowed moves, identical batch and minimum gaps before forwarding. Send each request to its respective hosted operation. At receipt, atomically write `{data,at,elapsed}` to `DIR/ID/check.response` or `DIR/ID/write.response` with the structured result, epoch milliseconds and call duration in milliseconds. Use a clock shared with the browser host.
3. Have a fresh participant run `node hosted-run.mjs DIR ID begin` and follow its instructions with `edit` and `finish`. Wait for the measured report and read back the saved revision and branch. Append the report with `verified:true` only after independently verifying the expected write or unchanged head. Pass the new JSONL path to `hosted-summary.mjs`. Inspect the retained PNGs in the trial directory.
