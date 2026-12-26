# Working on Turnkey

Work in this repository for the reusable viewer, build and project-loading code, public geometry and furniture helpers, generic validation, and project-format starters. See the [developer workflow](README.md).

- Treat the project passed to the CLI as the only source of its room names, level geometry, placement, accepted options, branding, deployment hosts, and private evidence. Keep sample data synthetic.
- Preserve the room, level, and asset builder interfaces. Additions should work with existing projects which omit optional fields. Use public imports for helpers used by project code. Keep project hooks optional and specify their fallback.
- Check a change against an independent fixture with its own room and level IDs. The package must be testable and buildable with no particular customer's project on disk. For UI work, also review the relevant behavior in a local preview.
- Ship reusable changes in a versioned package. Check the packed file list for application code and templates before release, and test installation from that archive. A project upgrade pins one release and its lockfile. Changes to a particular project or deployment belong in that project repository.

## Designing the hosted overview

- Assume agents drive most edits. Help people understand the design, see what changed and give input when needed.
- Keep the canvas full-window, especially on short screens. Put routine actions in the project and view menus. Reserve prominent prompts for changes or choices that need attention.
- On `main`, show no prompt when the displayed revision is current. When a newer revision is available, show **New design available** with **View latest**. Treat another branch as a deliberate choice and offer a quieter **Latest main** link.
- Let people choose when to switch revisions. Preserve the selected floor, room or wall when it still exists.

## Investigating performance

- Start with the [production performance guide](docs/performance.md). Use read-only Cloudflare aggregates for the affected operation. Check which Worker emits it, the release, sample count, outcome and comparison window. State any gaps in access or coverage.
- Keep raw logs, URLs and home data private. Separate real builds from reused work and the first usable view from complete geometry. Reproduce a suspected regression on an independent fixture and repeat the query after rollout.

## When adding or changing a control

- Consider its keyboard path during design. Start with native Tab, Enter and Space behavior. Give a dedicated shortcut to a frequent action with a clear benefit. Leaving a key unassigned keeps room for future tools.
- Check the [shortcut inventory](preview/keyboard-shortcuts.mjs) across modes that can be active together, including text entry, menus and dialogs. Prefer a focused or mode-specific binding. Explain the need for any new global key in the change summary.
- Follow the [shortcut guide](docs/keyboard-shortcuts.md) for shared hints, focus and hover reminders, and successful-use tracking. Cover the intended action and a case where the same key must leave it alone. Run `node --test tests/keyboard-shortcuts.test.mjs` and the affected browser fixture.

## Verify MCP availability for each release

- For every new feature or changed behavior, check how an MCP client can discover and use it. Keep the tool schemas, model documentation, validation and implementation in sync. If a feature is intentionally viewer-only, say so in the release notes.
- Test the packaged MCP tools with an independent fixture. Check which deployed services supply the tool catalog, handle edits and build previews. Verify their versions separately from the viewer deployment.
- Before reporting a feature as live, use the authenticated production MCP for the affected project to check the advertised tools, arguments and documentation. Exercise the feature safely on a disposable fixture or draft where possible. Preserve the user's design and report any unverified path, stale deployment or client refresh needed.

## External APIs and deployment changes

- When deployment code branches on a provider response, verify the response schema for the exact endpoint, API version, and HTTP method. Check field types, optional fields, and defaults. Link the source beside the test fixture. Treat extra fields observed in a single environment as optional.
- Build the passing fixture from the provider contract with unrelated optional fields omitted. Exercise the public entry point and assert that it promotes a verified upload and stops on missing or mismatched evidence. Reproduce the original failure against the old code when fixing a contract mismatch.
- Review the final commit before merging deployment changes. Independently check which response fields gate the upload or promotion and address blocking findings. A successful build or Wrangler dry run checks the bundle. Verify uncertain provider behavior with a read-only request or an isolated Worker.
