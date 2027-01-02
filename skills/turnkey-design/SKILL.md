---
name: turnkey-design
description: Inspect, model and compare rooms and furniture in a Turnkey home through its CLI, hosted HTTP API or connected MCP tools. Use for measured layout studies, visual comparisons and revision-aware design edits.
---

# Work with a Turnkey design

Use the user's connected Turnkey tools, or run `turnkey api list_homes` on a signed-in host. Match the requested home by ID, name or URL. Clarify ambiguous matches. Browser defaults do not select a project. Keep credentials out of scripts and output.

- Discover HTTP operations with `turnkey api openapi --project-id ID`. To run one, pipe JSON to `turnkey api NAME --input - --project-id ID`. Connected assistants use the same named operations directly. For per-project schemas, request `get_model_documentation` with topic `tool/NAME`.
- For one known room on MCP, use a current preloaded packet or call `get_room_edit_context` when available. It supplies the observed revision, editing path, access, poses, constraints and decisions. Check these before editing. For private source inputs pass both the working copy ID and current draft version. Read missing evidence separately if incomplete or truncated.
- Without this packet, resolve the intended branch once with `list_branches`. Pass its exact head as `revisionId` to `get_model_documentation`. Check `editPath`. For an empty project read `setup` and check measurements and assumptions before initialization.
- If you need the full room, read `get_room_context` and its related decisions. Use `find_model_objects` for IDs. Room footprints and wall endpoints use level-local millimeters. Furniture uses room-local millimeters relative to the room origin and yaw. Use measured placement envelopes for clearance. A rendered box alone does not establish free space.

## Make one furniture change or a group of changes

For native wall paint, use `set_wall_finish` when advertised with the wall ID and existing finish ID. Inspect shared walls and openings first. The full palette is in the pinned revision's `state.model.finishes`. Preserve the wall and window. Evaluate and save the same approved batch at the inspected head.

When `editPath` is `typed` and the room tools are available, use `evaluate_room_edit` for what-ifs. For an explicit save, `apply_room_edit` checks and saves the whole group in one call. Pass the observed revision as `baseRevisionId`, list ordered moves and rotations and include every requested clearance and minimum. See topic `room_edits`. Ask when the target or direction is unclear. Report the measured gaps and whether `saved` is true. Use the returned context for a follow-up on the same unchanged room. Refresh after a conflict or change to user, scope, decisions or version. Preserve the operation ID for identical retries.

## Explore alternatives

On a native (`typed`) revision use `query_geometry` for the saved design and `evaluate_project_edits` for one unsaved set of changes. To compare options use `evaluate_layouts` with one room, one pinned base, shared queries and independent furniture edit lists. Keep ranking in the caller. Use the person's criteria. Keep unknowns, truncated reports and unmeasured meshes visible. These static checks omit door swings and walking paths.

[Run or adapt the example](scripts/compare-layouts.mjs) with Node and the Turnkey CLI on PATH. It tries two orientations at 25 positions for one piece, filters for passing checks and the requested minimum gap, and ranks by largest measured clearance to the second piece. Supply actual IDs from the room. The output directory must be new.

```sh
node scripts/compare-layouts.mjs --project-id ID --branch main --room-id ROOM \
  --move CHAIR --anchor TABLE --min-mm 900 --out ./study
```

Inspect the PNGs or open the local comparison page. Check sightlines, door access and intended use. The example returns up to three alternatives and saves nothing in the project. For other criteria, change the generator and scoring function. For `working_copy` designs use the source workflow through MCP or `turnkey worktree`. Preview each draft and run strict review before committing. An unavailable editing path requires the appropriate host capability.

## Save only a requested change

To show an A/B comparison, call `compare_revisions` with the two saved revision IDs as `from` and `to`. Include `roomId` for a specific room. In supported clients the user can switch images in chat and select the image to open interactive 3D. Share the returned `viewerUrl` when available. Existing home access is required. If the person requests saving two finalists, create separate branches from the same revision and save each set of edits on its own branch before comparing. Keep unsaved exploration in `evaluate_layouts`.

For a selected native layout, submit the exact reviewed edits through `apply_project_edits` with both `baseRevisionId` and `expectedHeadRevisionId` set to the inspected head. If another edit moved it, compare against the new head and repeat the checks. Give each write a unique operation ID. After an ambiguous response, check `get_operation_receipt` or retry identical input with the same ID. Verify the resulting revision and share its pinned view.
