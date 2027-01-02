# Turnkey master plan

Working outline · 2 January 2027 · Proposed sequence for a one- or two-person team

**Help people agree on a specific change to a real home.** Make it cheap to try ideas privately, easy to inspect the same proposal together, and possible to recover what people decided and what happened in the house.

## What to build first

Start with one question that crosses the renderer, agent and collaboration tools. **Can we move this wall ten inches, and what do we give up on the other side?** Use the wall as a test of the platform. A furniture move is the simpler control case. Neither test needs a city code database.

| Feedback from use | Expensive to change later | Easy to change later |
| --- | --- | --- |
| Every interaction | Build and measure now. Object identity, spatial relationships, preview and save semantics, renderer and agent agreement. | Experiment now. Camera defaults, prompts, context size, comparison controls, model choice. |
| Only after a handoff or real work | Exercise one example now. Evidence history, permissions, revision references, backup and recovery. | Defer automation. Jurisdiction coverage, live prices, bid matching, maintenance services. |

Sequence by demonstrated capability. Keep at most one major expansion in progress alongside improvements to the edit loop. A later service can be tested manually as soon as a real household needs it.

## Starting point

The [core snapshot](https://github.com/ehfeng/turnkey/tree/c4b8b498c8f20adc271130d508c72666e20bb718) documents substantial foundations. Check capabilities on each deployed host and project before treating a workflow as available.

- **Present in core:** native projects and source-backed working copies, measured geometry, revisions, checkpoints, branches, comparisons, private proposals and decision history, public forks, agent tools, renovation tasks, forecasts, site reports and permit timing.
- **Narrower than the desired product:** the compact room client covers native furniture moves, rotations and static gaps. A gap between footprints says little about a swinging door. Recorded permit timing answers a different question from whether a particular alteration is allowed.
- **Evidence for the next experiment:** the [0.72 client study](https://github.com/ehfeng/turnkey/blob/c4b8b498c8f20adc271130d508c72666e20bb718/tests/benchmarks/room-agent/client-study.md) used 45% fewer newly supplied task tokens in a small synthetic comparison. Both approaches resolved 16/16 requests after retries. Test whether people correct the agent less often on harder tasks. The study cannot establish that.
- **Proposed work:** treat the rest of this outline as priorities to validate. Reuse existing behavior wherever it passes the tests below. Check the ongoing context work before opening a second implementation.

## The first four changes

| Order | Deliverable | Acceptance check |
| --- | --- | --- |
| 1 | One reproducible test suite for viewer and agent edits | Record baseline outcomes on two unrelated homes, including a multi-level one. Run the same scenarios after every change. |
| 2a | Renderer correctness and incremental rebuilds | Plan, elevation, 3D, measurement and a clean rebuild agree. A local edit preserves the camera and unrelated geometry. |
| 2b | Agent context and user control, alongside 2a | A user can change an agent preview, undo it, continue in chat and save once. An outdated or unauthorized request changes nothing. |
| 3 | One cross-room proposal that another person can inspect | Both sides of the wall appear in the comparison. A reviewer can identify the loss of space and reopen the exact alternative after the branch advances. |

If working solo, alternate 2a and 2b against the same failing example. Start with the first incorrect result. Performance tuning follows once the result is trustworthy.

### 1. Measure one complete edit

- **Furniture:** move a chair, rotate it, ask for the remaining gap, undo, then try an impossible fit. Include a missing dimension and an ambiguous reference.
- **Architecture:** shift a shared wall, resize an opening, inspect both adjacent rooms and attached objects. Repeat next to stairs. Check orientation, floor seams, cutaways, transparent walls, daylight through unintended holes and selection through occluded surfaces.
- **Collaboration:** run a preview, let a second person change the base, reconnect and retry. Include revoked access. Verify exactly which candidate each person saw.
- **Record per attempt:** intended result, correct on first try, user corrections, affected objects, model turns, tokens per correct outcome, tool calls, invalidated components, time to first correct frame, inspectable image and confirmed save. Split cold/warm, local/hosted, native/source-backed and phone/desktop. Keep private home content out of benchmarks.
- **Stop conditions:** unintended writes, lost edits, privacy leaks or disagreement about a measured result block expansion. Separate a change of taste from correcting a mistake.

### 2a. Make every view answer the same spatial question

- Establish durable semantics for units, coordinate frames, handedness, level elevations, wall faces, openings, room adjacency, attachment points and object identity. Test save, reload, branch, merge and restore.
- Derive views and queries from the same versioned geometry. Preserve the distinction between a measured footprint, a visual proxy and a detailed asset. Keep the rendering backend replaceable.
- Instrument which dependencies caused each rebuild. Try a material change, a single placement, a shared wall and an edit to a common builder. Compare incremental output to a clean review. Rebuild broadly when dependencies are unknown.
- Use [#129](https://github.com/ehfeng/turnkey/issues/129) for offline targets. Across 100 warm edits per class, aim for p95 ≤50 ms to a correct frame and ≤100 ms to an encoded 640 × 480 image. These are local viewer targets. Measure hosted and model time separately.

### 2b. Make every agent turn recoverable

- Start from the selected room, object, camera, exact revision or draft, relevant decisions, constraints and evidence. Fetch adjacent rooms and dependent objects when the operation touches them. Explain what is missing.
- Keep complete geometry with the host. Send compact context, then verified changes while the session is current. Refresh on stale selection, changed permissions, revision, decision or disconnected session.
- Use typed actions, deterministic checks and explicit preview/save intent. Return a visible result with measured deltas, unresolved questions and a receipt for a save. Preserve the source-backed review path. Use the wider project workflow for unsupported edits.
- Graduate from furniture to openings and then shared walls, one operation at a time. Compare results against the full-context baseline. Reject savings that increase avoidable corrections. Verify real host controls in [#130](https://github.com/ehfeng/turnkey/issues/130).

### 3. Prove the change survives a handoff

Use the current comparison, proposal and decision APIs. Pin the base, candidate, viewpoint, measurements, assumptions and affected objects. Show changed items and downstream consequences on both sides of the wall. Let a reviewer annotate, decline, counterpropose or accept. Preserve the reason and surface it on the next relevant edit. Recheck combined geometry even when independent changes merge cleanly.

Repeat with a synthetic paint example before committing to the data model. Buy A, apply B to some cabinets, approve C in a design, then restore an old revision. The touch-up answer stays B for those cabinets. Unknown finishes stay unknown. This is the smallest useful test of home history.

## Decisions worth making early

| Durable reference | Rule to preserve | Implementation that can wait |
| --- | --- | --- |
| Physical object, catalog variant and design instance | A moved item keeps its identity. A replacement gets its own history. Preserve retired links and explicitly map splits or merges. | A comprehensive catalog or automatic product matching |
| Observation and evidence | Keep source, units, uncertainty, author, observed time and entry time. A correction differs from a physical change. | Automated scan fusion, email imports and document extraction |
| Exact design and proposal | Preserve project, revision, candidate, decision and dependencies. A branch name moves. Record when changed inputs invalidate a review. | Custom workflows for every trade |
| Constraint or finding | Identify what it applies to, how it was derived, evidence date, severity and unknowns. Distinguish personal preference, geometric conflict, budget and external rule. | A universal rules engine |
| Scope of work | Tie quantities, assumptions and exclusions to a version of the change. Distinguish an estimate, a quote, an accepted scope and actual spend. | Automated pricing, bidding or purchasing |
| Access and history | Check access on every read. Keep private evidence, spending and service history out of public forks and render payloads. Verify revocation, export, deletion and recovery. | Professional team administration |

Use existing IDs and stores first. Keep design-dependent additions versioned with the design. Keep physical events independently correctable across design restores. Before expanding a schema, implement one real example and test an old home. Avoid requiring every agent to load the history of the house to move one chair.

## Expansion sequence

### 4. Get a new household to its first useful answer

**Question:** Will this particular sofa fit? Begin a manual trial during step 1. Invest in automation after measurement corrections survive an edit.

1. Use a plan, photos and a known span, or a manually described room. Give the person an editable candidate with uncertain dimensions marked.
2. Test a structured one-room scan fixture through the same importer. Then test the ChatGPT → App Clip → RoomPlan → review → return flow on a supported device. In parallel, try plan plus ordinary phone video using the user's connected agent. Retain the browser/manual path.
3. Request the one measurement that could change the answer. Resolve conflicting evidence explicitly. Apply corrections without erasing unrelated choices. Expand to multiple rooms, levels and rescans after one-room recovery works.
4. Track time to first answered question, abandonment, measurement requests, corrections and wrong fit claims against independently measured rooms. Include failed attempts.

**Advance when** someone unfamiliar with Turnkey can answer the original question, correct the model and reopen it without the maintainer. A borderline fit should prompt a check.

### 5. Explore real alternatives and reach agreement

- Import product links, images, dimensions and variants. Start with fast proxies, then add verified assets, finishes, real-scale tile patterns, cutouts, built-ins and material libraries. Distinguish manufacturer dimensions from guessed ones.
- Expand checks to door and drawer sweeps, usable circulation, installation access and delivery paths. Show where uncertainty matters. Rank feasible options using household priorities. Preserve alternatives when preferences conflict.
- Support inspiration boards, suggestions from separate agents, public design forks, reusable components and feedback to authors. Let people compare a shortlist at matched viewpoints and resolve spatial conflicts visually.
- Improve invitations, role-specific review, pinned links, walkthroughs and presence. Test access requests and private previews against [#14](https://github.com/ehfeng/turnkey/issues/14) and [#12](https://github.com/ehfeng/turnkey/issues/12). Measure two-browser push and fallback against [#128](https://github.com/ehfeng/turnkey/issues/128).
- Add higher-fidelity lighting, photoreal stills, panoramas and tours when they resolve a recurring decision. Label concept imagery separately from geometry-faithful views.

**Advance when** a household can compare real options, explain the tradeoff, choose one and share exactly that scope with a third party without a narrated walkthrough.

### 6. Explain the work, money and time

- Begin with one trade. Turn a backsplash revision into measured area, preparation, cuts, waste, materials, labor and shared setup. Allow a person to correct the scope. Compare what changes if the crew is already there.
- Include a household budget early as a private input. Start with manual rates and documented ranges. Show opportunity costs, fixed minimums, assumptions, excluded items and unknowns. Add licensed local pricing only after checking coverage, permitted uses and cost.
- Attach the scope to existing tasks, deliveries, dependencies, crew reports and forecasts. Compare alternative schedules without changing committed work. Generate a review packet with plans, elevations, selections, dimensions and open questions.
- Ask an independent estimator to price held-out scopes. Track missed tasks, ordering of alternatives, incremental cost error and eventually range coverage against comparable bids and actuals. Record approved changes separately.

**Advance when** a contractor can flag a missing task, a homeowner can see how it affects both price and schedule, and a revision makes stale quotes visible. Defer precise whole-home estimates until validated.

### 7. Add local knowledge where it changes a decision

- Trial one project type in one jurisdiction. Attach property facts, zoning, permit triggers, applicable code editions, official sources, effective dates and review status to the affected change. Mark items that require professional judgment.
- Separate applicability, submission requirements, timing, inspection and final sign-off. Reuse permit history for timing. Preserve the exact drawing set submitted, comments received and subsequent revisions.
- Start with human-curated checklists. Expand to rule checks, document assembly, submission integrations and professional exports such as IFC only in response to repeated handoffs.

**Advance when** a reviewer can reproduce the source and inputs behind each finding, spot an unresolved question and tell which findings a design or rule change invalidated. A passed model check alone never establishes legal approval.

### 8. Coordinate commitments and preserve the finished home

- **Execution:** comparable bids, explicit exclusions, selections, orders, responsibilities, change orders, site photos, punch lists and closeout. Keep approval of a design separate from authority to spend or start work.
- **Ownership:** expand the early physical record into finish lookup, appliance identity, receipts, manuals, warranties, repairs, maintenance reminders and redacted handover. Allow phone capture without loading 3D. Start this independently after step 3 if owners repeatedly need it.
- **Learning:** with permission, compare proposed, quoted, accepted and actual changes. Separate private history from shared aggregates. Feed verified discrepancies back into future scopes, schedules and fit checks.

**Success test:** a new person can establish what was proposed, what someone authorized, what changed on site, what it cost and which evidence remains missing. A future owner gets only the material deliberately handed over.

## Keeping the plan small

- **Run from day one:** one fresh-household onboarding trial and one two-person review alongside development. Each week, replay the most consequential failure as a synthetic test. Track the share of real questions resolved without maintainer intervention.
- **Before relying on the hosted service:** rehearse isolated restore [#5](https://github.com/ehfeng/turnkey/issues/5), measure incremental household cost separately from model, rendering and delivery costs [#131](https://github.com/ehfeng/turnkey/issues/131), and verify authenticated event replay before enabling external automation [#132](https://github.com/ehfeng/turnkey/issues/132). Keep the headless API, CLI, MCP and viewer consistent. Test capability discovery and fallback on older homes.
- **Reorder on evidence:** if new users cannot get a room in, prioritize intake. If they distrust it, prioritize verification. If they can edit but cannot decide, prioritize comparison and sharing. If the same quote or rule keeps blocking a decision, pilot that single service. Keep general infrastructure behind demonstrated needs.

## Working references

- [Product philosophy](https://github.com/ehfeng/turnkey/blob/main/docs/philosophy.md) · [Project data and ownership](https://github.com/ehfeng/turnkey/blob/main/docs/project-data.md) · [Project API](https://github.com/ehfeng/turnkey/blob/main/docs/project-api.md) · [Performance](https://github.com/ehfeng/turnkey/blob/main/docs/performance.md)
- [Room agent experiments](https://github.com/ehfeng/turnkey/tree/main/tests/benchmarks/room-agent) · [Context client PR #143](https://github.com/ehfeng/turnkey/pull/143) · [Privacy and retention](https://github.com/ehfeng/turnkey/blob/main/docs/privacy-and-retention.md)
- Prior design briefs: `interior-design-spec-v0.5.docx`, `Turnkey-Capture-Spec.md`, `Turnkey-Home-Records.md`. Treat these as proposals where they differ from the current implementation.
