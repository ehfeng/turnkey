# Which room edits benefit from specialized tools?

**Sol and Terra · Turnkey 0.72.0 · Synthetic native designs**

Keep the small position adjustment as a control. Prioritize relevant room and catalog data, a direct wall finish operation and measured cabinet runs. Send the app constraints such as “widest oak side table that fits” whenever the answer depends on exact arithmetic. Verify the resulting view as well as the saved design.

## Same six requests per agent, four local workflows

Each row covers both agents. Every agent produced one first proposal per request. The evaluator saved proposals in isolated databases through Turnkey's native project MCP handler and checked the entire resulting state and revision history. A correct refusal leaves the database unchanged.

| Context and proposal | First-pass correct | Agent proposals | Saves | Input | Command | Total task tokens |
|---|---:|---:|---:|---:|---:|---:|
| Full room and native edits | 12/12 | 12 | 10 | 11,286 | 954 | 12,240 |
| Compact room and native edits | 12/12 | 12 | 10 | 4,980 | 953 | 5,933 |
| Compact room and higher-level operations, agent selects asset | 11/12 | 12 | 9 | 4,748 | 353 | 5,101 |
| Same operations, app selects widest fitting asset | 12/12 | 12 | 10 | 4,740 | 364 | 5,104 |

The final prototype used **58% fewer task tokens** than full context and 14% fewer than compact context with native edits. This works out to about 1,020 → 425 tokens per correct request. The first higher-level version had one incorrect selection. It cost about 464 tokens per correct request when counting the failed attempt. No unexpected changes were saved.

The control already provided the active room and appropriate command family. The comparison isolates the information and commands after routing. Each trial made two pinned host reads for context and verification. Each accepted edit used one atomic MCP save, even for native commands with several edits. Both agents returned a refusal before dispatch for the impossible run in every workflow. There was **no reduction in agent turns**. A turn reduction would require another comparison that includes discovery or recovery.

## Which tasks changed?

New input and command tokens summed across Sol and Terra. The last column isolates the extra gain from specialized commands once context is compact.

| Request | Full | Compact | Final | Compact → final |
|---|---:|---:|---:|---:|
| Paint the window wall to match the opposite wall | 1,804 | 1,172 | 868 | −26% |
| Swap two base units for two drawer units | 2,343 | 1,073 | 866 | −19% |
| Build a three-unit run between appliances and storage | 2,451 | 1,176 | 962 | −18% |
| Select and add the widest matching side table | 1,752 | 844 | 772 | −9% |
| Reject a cabinet run that is 1 mm too long | 2,184 | 912 | 888 | −3% |
| Nudge the side table 5 cm | 1,706 | 756 | 748 | −1% |

- **Paint.** The agent named one wall and one existing swatch. Native commands otherwise needed to reproduce the wall and window, since removing a wall also removes openings. The helper checks that one atomic reconstruction preserves the rest of this typed scene. The local fixture checks the retained trim and four wall solids around the window. Reject unsupported attachments and imported wall meshes. A dedicated finish edit would avoid reconstruction and the change to wall array order.
- **Cabinetry.** The agent identified the anchor pieces and ordered widths. The application computed centers and checked both ends. The swap retained the original 1,200 mm span. The new run used 600 + 750 + 600 mm, with 25 and 50 mm gaps in 2,025 mm of space. Requiring 51 mm at the second end made it infeasible. These are measured, aligned catalog boxes. The study does not cover fabricating joinery, designing doors, finishes, installation or real-world clearance advice.
- **Addition.** The room APIs omit unplaced options. The harness read the pinned catalog and supplied all candidates. In the first specialized trial, Terra chose a 700 mm oak table for a 650 mm limit. The client caught the error before writing. In a fresh repeat, both agents specified the exact catalog family and clearances. The helper selected a 600 mm oak table, skipped the 650 mm walnut one and checked the placement. This intervention followed an observed failure. Independent size-boundary checks are in [insert-piece.mjs](insert-piece.mjs).
- **Adjustment.** Both agents moved the table 50 mm toward the bookcase with exactly 150 mm left on each side. Specifying the two checks increased command tokens from 50 to 74 across both agents. The existing guarded move is valuable for correctness even with negligible net token savings.

## Hosted pilot

A separate, authenticated 0.72.0 pilot used a combined three-room home with a larger catalog. Fresh Sol and Terra participants received packets made from the hosted room and catalog reads. The tested adapters ran locally, sending structured edits to existing hosted tools. A relay checked proposals against a synthetic copy before dispatch. All ten requested saves passed these checks on the first try. The agents identified both impossible requests without attempting a save.

**12/12 expected outcomes.** Checked each save's exact parent and operation ID, complete stored state, measurements, eight isolated branch heads and the unchanged main revision. Each nudge used the actual table the same agent had just added. The test home was archived. This pilot had no control group and no real users.

The hosted floor plan and isometric tools returned schematics. Their fixed palette cannot demonstrate a paint change. The hosted 3D tool returned `render_unavailable` for this native fixture. Turnkey's local comparison renderer showed the saved color change after rotating the camera toward the window, which was hidden in the default cutaway. Both hosted readbacks passed the local Three.js material and cutout checks. Only the local paint fixture used a separate retained trim mesh. Count a correct save and a visible result separately.

## Method and limits

- GPT-6.2 Sol and GPT-6.1 Terra each received six independent synthetic tasks in a single session per workflow, in the same order. A fresh session was used for each model and workflow. No feedback about correctness or retries during collection. Four workflows gave 48 local proposals. The hosted pilot added 12. Repeated fixtures and small samples limit generalization.
- Count minified task packets, including request, command guidance, room and candidate catalog, plus minified proposals with `o200k_base`. Full-room revision IDs vary across database seeds. Offline counting normalizes them to one UUID. Excludes orchestration, history replay, hidden reasoning, tool transport, results shown directly by the host and billing. These figures do not estimate elapsed time or human corrections.
- The compact projection is specific to the measured fixtures. It assumes preselected tools, axis-aligned items and access to a pinned snapshot. Large catalogs need scoped reads. Arbitrary requests, missing intent, stale reads, imported designs and varied floor plans need separate coverage before deployment.
- A read-only 24-hour aggregate ending 2027-01-02 01:20 UTC for the account Worker's `apply_project_edits` showed only version 0.70.0 (66 successes). It cannot establish 0.72.0 performance or separate these tasks. No timing inference is included.

## Replay without credentials

Use the repository dependencies and a Node release supporting `node:sqlite`. From this directory run

```sh
node mixed-check.mjs
node --test insert-piece.mjs module-run.mjs wall-paint.mjs
```

With `js-tiktoken@1.0.21` available to Node, run `node mixed-check.mjs --tokens`. The replay uses [local proposals](mixed-proposals.jsonl) and [hosted proposals](mixed-pilot.jsonl) against fresh local fixtures. It preserves the original rejected selection in the regression checks. It never contacts a hosted service.

For a new participant, create an empty scratch directory and run `node mixed-trial.mjs DIR ARM MODEL` from here. Choose an arm from `full`, `compact`, `intent` and `fit`, and a model label from `sol` and `terra`. Return each proposal as the last single-quoted JSON argument to the same command until complete. Give participants only those task packets. Keep prospective data separate from the checked-in observations.
