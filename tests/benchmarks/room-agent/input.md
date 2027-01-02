# Getting the first checked room change on screen sooner

**31 December 2026 · Hosted synthetic home · Prototype client**

Keep the room available, give **one agent short commands with readable furniture IDs**, and show the checked, unsaved layout while the save runs. With the full room, this cut the median time to submit an edit from **3.74 to 2.46 seconds** and the first visible change from **4.35 to 2.96 seconds**. The earlier [3.69-second result](hosted.md) used just one request. The control here repeats that interface across three requests.

## What changed the first few seconds?

Both agents received ordinary requests. A user asking for several changes can still say “Slide the sofa 45 cm toward the table, turn the bench +90 degrees, and move the chair 60 cm toward the bench” and specify the two minimum gaps. With short commands the **agent** can send the following in one call.

```text
toward sofa table 450, turn bench 90, toward chair bench 600, gap sofa table 1250, gap bench chair 1800
```

Turnkey converts this to the same ordered, typed actions and clearance rules as the JSON control. The host supplies the room, access scope, exact revision, requested preview or conditional save, and operation ID. The model still has to select the right objects, encode every change and include both guards. All 30 scored single-agent commands were correct on the first attempt.

Each row shows medians of six trials. Each model column covers three. Sizes are UTF-8 bytes for the request, instructions and room together, then for the agent's edit argument. They exclude the CLI wrapper.

| Room and command | Input / edit bytes | Submit | First visible | Sol visible | Terra visible |
|---|---:|---:|---:|---:|---:|
| Full, JSON | 2,786 / 321 | 3.74 s | 4.35 s | 4.67 s | 4.29 s |
| Compact, JSON | 1,664 / 321 | 3.82 s | 4.35 s | 4.34 s | 4.46 s |
| Full, short | 2,621 / 105 | 2.46 s | **2.96 s** | 2.94 s | 2.97 s |
| Compact, short | 1,499 / 105 | **2.36 s** | 3.21 s | 2.98 s | 3.45 s |
| Compact, numbered rows and explicit units | 1,622 / 54 | 2.68 s | 3.28 s | 3.45 s | 3.24 s |

**Comparisons within the same model and request** give a better read on what to combine. The median of paired differences can differ from the difference between group medians.

- **Command format.** Short commands saved **1.32 s to submission and 1.20 s to first change**, winning 12 of 12 comparisons on both measures. Submission savings were similar with the full room (1.31 s) and compact room (1.34 s). This measures the whole interface change, including shorter instructions and fewer generated characters.
- **Room size.** Compact rows saved a median **23 ms to submission** and 50 ms to first change. They won 7 of 12 and 6 of 12 comparisons respectively. With short commands, compact rows saved 50 ms to submission in matched trials. Hosted check times also varied, with medians of 340 ms for full and 582 ms for compact. There is little evidence here for dropping room detail solely for latency.
- **Combined.** Compact plus short beat the full JSON control in 6 of 6 trials, saving a paired median 1.35 s to submission and 1.10 s to first change. The additional benefit beyond the command change was small and inconsistent. Numbering pieces and accepting units roughly halved the remaining output bytes, yet took a paired 322 ms longer to submit than compact with readable IDs. That arm changes two things together, so it cannot isolate unit handling from ID lookup.
- **Drawing.** In the full JSON control the time before submission accounted for a median 86% of the wait to the first change. Across all 30 trials the median from receiving the hosted check to a changed frame was 71 ms, including the relay. Dispatch to changed pixels took 17 ms. Further reducing this card's graphics has little room to help. A cold 3D viewer is a separate question.

## Can other work run at the same time?

### Refreshing an open room

We alternated six serial and six parallel [sets of hosted reads](input-reads.jsonl) for branch access, room facts and model documentation at a known revision. The median elapsed time fell from **1.89 to 0.77 s**. This matters for a client that waits on these reads. The warm control above already excludes them. In a cold session first establish authorization and a revision to read.

### Two agents, one checked edit

In three further [synchronized trials](input-races.jsonl) we combined full context, short commands, a background refresh and simultaneous Sol and Terra proposals. Each used a fresh branch. The host held evaluation until fresh access, head, room facts including decisions, and tool compatibility were confirmed. It accepted only one eligible proposal, issued one check and at most one write, and returned a shared receipt. Both proposals in every pair matched the independent answer key.

| Request | Refresh ready | Sol submitted | Terra submitted | Winner validated locally | First visible | Saved |
|---|---:|---:|---:|---:|---:|---:|
| Arrange | 0.40 s | 2.35 s | 4.04 s | 2.39 s | 2.84 s | 5.58 s |
| Aisles | 0.70 s | 2.53 s | 2.53 s | 2.58 s | 2.96 s | 5.76 s |
| Corner | 0.67 s | 2.43 s | 2.46 s | 2.47 s | 2.86 s | 5.41 s |

Prompt release times differed by at most 3 ms. Refresh finished before the winning command every time. Sol won all three, including one by 4 ms. **One agent remains the default recommendation.** The two-agent median of 2.86 s is only 0.10 s below the single-agent full/short median. This small follow-up ran one edit at a time with faster checks, so it cannot establish a causal gain from racing. Two agents also mean two model calls, and syntax alone cannot establish that the fastest proposal reflects intent.

Only reuse a snapshot already authorized for this agent and user. Discard the proposal if current permissions, branch head, room facts, decisions or editing capabilities differ. Decisions may change independently of the revision. Keep the exact-head write guard even after a successful refresh.

### Bypassing the agent for a precise preview

An opt-in [local parser](input-fastlane.mjs) recognized “Move sofa 450 mm toward table, keeping at least 1250 mm clear.” Six [hosted previews](input-direct.jsonl) showed a 1,350 mm gap in a median **445 ms**, including a 354 ms check. None saved. This is a simpler workload with no matched model comparison. It illustrates what a precise command or a selected-object control could do. The parser deferred all three complex requests and rejects stale, ambiguous or unsupported cases. Keep an agent for ordinary language.

## What the results cover

- **Hosted work.** The authenticated account and project coordinator each reported 0.70.0. The service provided `evaluate_project_edits` and `apply_project_edits`. The local adapter used the prototype room operations, checked the proposed batch, and sent that identical batch with an exact head and a unique operation ID. Readback verified every branch head, parent, operation and all five poses for 33 saves. Main stayed at the initial revision. The new private QA home was archived. No deployment or customer design changed.
- **Measurement.** A fresh low-effort `gpt-6.2-sol` or `gpt-6.1-terra` session received one request and a warmed room. Submission includes agent orchestration and command transport. First visible includes the real hosted check and the local [Chromium frame meter](hosted-frames.mjs) observing vacated and occupied pixels for all three changed items and the unsaved badge. Confirmation required a separate saved frame. There is no measurement of model startup, cold loading, the production chat UI or full 3D rendering.
- **Save tail.** The 30 single-agent trials used up to three independent concurrent runs. Across them the saved badge appeared at a median **7.40 s** and the reply-gated panel at **9.74 s**. Seven write calls took 16.83–28.71 s, including four in full/short, where the saved badge median was **24.48 s**. These include connector and scheduling delays. No evidence isolates the cause or shows faster saves. Keep “Preview · Unsaved” visible until confirmation and investigate write queuing separately.
- **Limits.** This is a small five-piece native room with explicit instructions and passing guards. The four main variants were interleaved, then the numbered variant followed. Results do not establish performance on open-ended design, cluttered rooms, source-backed plans or high loads. The benchmark stops a wrong command before service calls using an exact key unavailable in a real product. No included trial needed a retry. An incomplete timestamp read stopped vx628 before evaluation. The runner now publishes the timestamp atomically. A fresh participant reran the case as vx631. [Raw rows](input-observations.jsonl) retain the exclusion.

## Reproducing the experiment

From this directory, run `node input-summary.mjs` for matched medians, pipeline timings and exclusions and `node input-overlap.mjs` for the other three experiments. Both accept `--json`. Run `PLAYWRIGHT_MODULE=playwright-core node --test input-*-check.mjs hosted-frames-check.mjs` with Chromium installed.

1. Follow the [hosted protocol](hosted.md#reproduce) using a new private synthetic fixture and fresh branches. Use the [three requests](input-cases.mjs) once per agent and variant. In the plan set `progressive:true`, `repeat:1`, `contextMode` to `full` or `compact`, and `commandMode` to `json`, `short` or `indexed`. Numbered trials used compact only. Never send the answer key or connector credentials to participants.
2. Run the [meter](hosted-run.mjs) and authenticated relay as in that protocol. For solo trials, run a fresh participant through `begin`, `edit` and `finish`. Record any invalid attempts. Include failures or exclusions in the data. Before marking a result verified, independently compare the hosted revision and the measured poses, guards and gaps with the fixture.
3. For paired trials use two independent Sol sessions with `model:"sol"`, `race:true`, `progressive:true` and full/short. Have the clients run `node input-race.mjs DIR ID sol-a begin` and the equivalent for `sol-b`, then replace `begin` with `edit` and `finish` as prompted. At the shared start, dispatch all three reads concurrently. Compare with the authorized snapshot before forwarding any check. Record each read duration and relative refresh completion under `refresh`, and attach `race-report` under `race`.
4. For a direct preview use `node input-fastlane-run.mjs DIR ID` with the same warm fixture. Forward only the check on the unchanged seed. Verify the head stayed pinned, retain the report and archive the test home after all readbacks.
