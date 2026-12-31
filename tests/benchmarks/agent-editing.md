# Conversational editing in Turnkey

**Project brief · 31 December 2026 · Investigation on `5071cd3`**

Start with the time from sending an instruction to seeing enough evidence to make the next decision. Acknowledging receipt alone does not count. Track time to a verified save separately.

**First bet**

Give the agent useful measurements with a draft edit. In one historical group, seven source previews took a median 5.6 seconds without producing a still. In a local experiment, halving both image dimensions roughly halved the bytes but saved little capture time. Skipping an unnecessary build or agent round trip has a better chance of changing the conversation. Measure both before investing in another image cache.

**Proposed target**

Once the room and object are known, aim for a useful answer within 2 seconds at the median and 5 seconds at p95, including the agent. Measure the end-to-end baseline first and keep the time to a correct save at least as good.

## Proposed conversation on a private source draft

> **Move the bench 20 cm toward the other one.**
>
> Draft updated. The gap between the two modeled footprints went from 1.4 m to 1.2 m. The full room hasn't been checked.
>
> **Try 60 cm from where it started.**
>
> That leaves 80 cm. The earlier position is still available.
>
> **Keep the first option.**

At this point the agent restores that pose in the current draft, checks the result and reports the saved revision only after the save succeeds. If review finds a problem, it keeps the draft and explains the conflict.

The first two answers need the two footprints, the movement and the version. A lighting or finish choice needs an image. A source file change may need a build before we even know which objects moved.

## What to try first

| User intent | Use today | Experiment |
| --- | --- | --- |
| Move an identified object on a native design | Evaluate the batch with the relevant measurements. Apply the chosen edits against the exact head only when asked to save. The native preview already runs asynchronously. | For explicit saves, test one guarded evaluate-and-apply call that returns the measurements. Stop on warnings, unknowns, truncation, stale head, failed criteria or missing access. Preserve the current two-call path. |
| Compare native furniture layouts | Use `evaluate_layouts` for up to 50 candidates in one room, without pictures. Request up to three finalists with previews. | Return a compact shortlist with changed dimensions, failed criteria and stable candidate IDs. Let the agent rank tradeoffs. |
| Adjust furniture or an opening in a source-backed model | Keep one private working copy. Batch typed operations with `edit_working_model`. The current receipt establishes the new draft version. | Return the actual changed pose or endpoints, bounded placement issues, requested distances and any missing coverage with that receipt. Offer a small plan showing old and new outlines. |
| Change a custom built-in or finish controlled by code | Read relevant files together, up to 16 per call. Apply one atomic file batch. Confirm only the version and paths until the build shows what changed. | Let builders opt in to named editable parameters with units, bounds and dependencies. Show a provisional outline or swatch for those parameters. Compare against the built result. Fall back to compilation for arbitrary code, shared geometry or stale mappings. |
| Inspect an image or save a source edit | Request a room draft when visual inspection is useful. For a save with no intermediate visual decision, go straight to `review_working_copy`, inspect its viewer link, report and warnings, then commit with matching annotations and head. | Compare direct review, a reusable validated preview, and a deferred preview followed by review. Choose by time to the requested outcome. A deferred preview can add a second build. |
| Change a delivery date | Match the task and schedule version with `get_renovation`. Use `preview_site_update` for a hypothetical or `record_site_update` for a confirmed report. | Use this as a control case with no rendering. Test a short reply with the finish-date change and affected tasks. Slow turns here would point toward tool selection, network or agent time. |

### First sprint, in priority order

1. **Measure whole turns and change the agent instructions.** In the same client and model, replay cold opens and warm follow-ups. Test a narrowly scoped `get_model_documentation` request with the exact revision and topic `edits`. Fetch room context and instructions in parallel once IDs are known. Reuse immutable IDs and the last receipt. Refresh permission and decision data, which can change at the same revision. Resolve conflicting [preview-first guidance](../../skills/turnkey-design/SKILL.md) and [error recovery](../../server/project-api.mjs) against the [direct review path](../../docs/hosted-authoring.md). If model or tool discovery dominates, test a smaller task-specific tool listing and one compact room context call before optimizing compute.
2. **Prototype immediate draft evidence.** [updateModel](../../server/source-working-copies.mjs) already has both states. It discards the array of [draft placement issues](../../shared/project-model.mjs). Return an optional summary on the same idempotent receipt, scoped to the actor, working copy and exact draft version. Report modeled gaps only where envelopes and coordinate frames support them. Identify missing measurements, generated geometry, swings and routes as unchecked. A records-only edit supplies no placement evidence. Keep old clients working. Update MCP discovery, schemas, examples and fallback together.
3. **Avoid obsolete work.** For five successive drafts, finish a running check and keep only the newest queued speculative check for that editor and copy. Always honor an explicit review of a pinned version. Never carry an old result over to the current version. Show a failure on the matching draft, and fetch status on the next interaction in clients without push updates. A source save still waits for strict review, matching report, current version, annotations and unchanged head.
4. **Speed up unavoidable builds.** Compare one strict pass with two passes on the same edits, including arbitrary builder code. Measure verified checkout reuse, transfer of changed inputs only, serialization, assembly, storage and queue time independently. A builder cache hit can still require the remaining stages. Test reusing a verified checkout across edit and review where the provider does not already do so. Keep clean builds as the correctness reference.

### Two experiments for repeated edits

- **“A bit farther.”** Keep a short-lived reference to the selected object, branch or draft, original pose, current version and coordinate frame. Let the service resolve a relative movement against that version and return the new absolute pose. Recheck access on every call. Reject an ambiguous direction, a changed selection or a stale version. Compare sequential calls and wrong-object edits against absolute pose requests.
- **“Show me.”** On an opted-in private draft, send the small pose change to an already open viewer. Draw a provisional outline on the current camera without waiting for an image to travel through the model. Replace it only with matching verified geometry. Keep the ordinary viewer on the revision the person chose. Clients without an open viewer get the text result and optional small plan.

### Which graphics are worth caching?

- **Movement and fit.** Draw the changed object and dimension on a stable room plan. Render boxes or silhouettes without materials or shadows. Reuse a private room outline and verified object index, then overlay the current pose. The [source object reader](../../server/room-source-objects.mjs) can otherwise load meshes repeatedly. Its partial bounds cannot establish clearance.
- **Material, perspective and sightlines.** Use the same camera for comparisons. Test a room crop, flat shading and reduced textures against the smallest detail the user must judge. Preserve material detail for a finish decision. The [draft reducer](../../server/draft-detail.mjs) already simplifies selected assets on supported room drafts. Cache those derivatives lazily across edits before pre-rendering camera angles.
- **Repeat views.** [Saved views](../../hosted/worker-render.mjs) already cache JPEGs and briefly reuse browser sessions. [Draft previews](../../server/source-working-copies.mjs) can reuse scenes separately from stills. A new pose can invalidate every final image while leaving most individual assets unchanged. Prefer reusing unchanged parts. Measure repeat frequency, hit rate, time saved after lookup, storage and eviction cost.
- **Cache boundaries.** Check access on every read. Scope derivatives by project, repository and editor as applicable, verified content, reduction settings and runtime. Include exact scene, camera, framing and visible layers for final images. Bound bytes and lifetime. Miss on uncertain dependencies. Keep reduced assets outside measurement, strict evidence and publication.

## Evidence and limitations

Read-only [Worker aggregates](../../docs/performance.md), sample interval 1. Windows A and B each span 72 hours, starting 25 and 28 December 2026 at 09:00 UTC respectively. B ended 31 December at 09:00 UTC. Rows are separate groups. Durations overlap, especially when review joins a background check. Do not sum them or infer a conversation from timestamps.

| Window and emitting component | Operation and outcome | n | Median | p95 |
| --- | --- | ---: | ---: | ---: |
| A · Account MCP 0.68.1 | File batch succeeded | 7 | 942 ms | 2,515 ms |
| A · Account MCP 0.68.1 | Working copy preview succeeded | 7 | 5,721 ms | 6,068 ms |
| A · Coordinator 0.68.1 | Deferred whole-house build ready, no still | 7 | 5,612 ms | 5,975 ms |
| A · Coordinator 0.68.1 | Review joined existing job, ready | 6 | 4,503 ms | 4,785 ms |
| A · Coordinator 0.68.1 | Non-clean whole-house strict build ready | 7 | 5,118 ms | 7,076 ms |
| B · Account MCP 0.70.0 | Room context succeeded | 9 | 306 ms | 710 ms |
| B · Account MCP 0.70.0 | Native edit succeeded | 2 | 93 ms | 99 ms |

In A the seven deferred builds used ready compute. Median compiler time was 2,609 ms and inline checkout 722 ms. The non-clean strict group had a median of zero builder executions. One separate clean strict build took 22,262 ms. In B there were no source preview or build events, and a single saved-view render returned an error after 6,057 ms. The samples are small and may include tests. They cannot establish current source latency, a change between releases, or how much of a 10–30 second conversation was server time.

### Independent probes

On macOS ARM64 with Node 26.4.0, run `node tests/benchmarks/agent-turn.mjs` from the repository root for the two-bench experiment. It uses local MCP handlers and synthetic state. The full documentation response was 35,912 bytes. Requesting the edits topic returned the same edit path in 3,786 bytes. Three layouts took 3,032 bytes without images and 65,820 with them. These are uncompressed JSON-RPC bodies, which do not measure model tokens or elapsed time.

On the source path, three 644-byte draft responses omitted placement diagnostics. Running the same model operations and querying the resulting inputs separately yielded gaps of 1,200 mm, 800 mm and zero. The last edit produced a 400 mm overlap. The benchmark checks the poses, retries, unchanged branch head and zero builds. The following additional experiments ran outside the shipped application.

| Probe | Observation | Decision |
| --- | --- | --- |
| Eight-stool draft, in-memory SQLite, scratch receipt prototype | A 200 mm move changed the modeled gap from 410 to 210 mm. Overlap flagged, retry identical, stale write rejected, head unchanged, zero builds. | Return evidence with the edit. The receipt itself was already fast. |
| Same prebuilt synthetic room, fresh local software-rendered browser per still, seven alternating samples per size | 640 × 480 median 933 ms and 11,489 bytes. 320 × 240 median 916 ms and 5,724 bytes. Typed isometric schematic median 23 ms over 31 samples. | Fewer pixels cut bytes. The schematic skips browser capture and omits visual detail. Retest cold and warm on the actual host. |
| One synthetic 2,048 × 1,024 PNG reduced to 384 × 192, five samples | 2,072,469 to 67,816 bytes, median transform 99 ms. | Test reuse of derivatives on texture-heavy rooms. |
| [Compiler fixture](../fixtures/compiler-cache.mjs), seven paired warm edits, shared builder, scale 4 | Validated preview median 427 ms. Deferred preview median 380 ms. Median elapsed for deferred plus strict was 686 ms. Each strict output matched the ordinary validated preview. | Measure first view and total review separately. |
| Five rapid previews with first background check held, stub builder | All five checks ran, including three queued versions already superseded. | Test running two checks under the same conditions. The test counted jobs only. |

### How to decide

Replay a nudge, an alternative layout, an opening edit, a source finish change, a shared builder edit and a rapid five-edit sequence on independent small and asset-heavy homes. Randomize variant order. Separate cold, warm, cache, join and real-build outcomes. Start with 30 paired runs per common path, then collect enough samples to assess the tail. Record client timestamps for send, first tool dispatch, each result, first useful answer, first usable visual, strict result and durable save. Count sequential tool rounds, bytes, retries, conflicts, incorrect answers and abandoned drafts. Keep raw prompts, designs and identifiers out of operational logs.

Promote only variants that improve the requested milestone without increasing bad saves or silent omissions. Test unsupported geometry, stale versions, concurrent edits, revoked access, cache eviction, duplicate requests and interrupted reviews. Compare diagnostics and exact scene fingerprints with clean reviews. Verify the packaged MCP contract on an independent fixture, then check app, coordinator and compute versions separately before repeating the production comparison.
