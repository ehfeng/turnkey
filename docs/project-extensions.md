# Project extensions for application forks

An application fork can save additional project data while sharing Turnkey's core format. A home keeps its project ID, SQLite coordinator, history and access rules when a compatible build takes over. Code deployment and project assignment are separate operations. See the [rollout plan](data-architecture.md) for routing and cutover work.

## Decide where a change belongs

| Change | Owner |
| --- | --- |
| A tool for editing existing rooms or furniture | Application code using existing typed edits |
| A private circuit schedule referring to room IDs | A registered namespace in `state.extensions` |
| A new definition of a room, coordinates or placement | A reviewed core change with a migration, or an independently hosted format |
| Invitations, roles and deployment assignment | The trusted directory |

The project schema stays at version 1. Each accepted revision can reference one additional SQLite component containing the extension map. Unchanged maps reuse the same component. No table migration, directory lookup, Git publication or extra write transaction is required. A revision predating this feature can omit the map.

## Install a definition

Assign each namespace to a single owner. Pick a stable lowercase dotted name. Give incompatible experiments different names, even on separate application branches. Never reuse a version for a different meaning. A validator can check declared relationships, but cannot detect two teams assigning different meanings to an identical number.

Only trusted project hosts install validators and migrations. Never load these functions from customer state or run arbitrary fork code inside a coordinator.

```js
import { startLocalProject } from 'turnkey/local-project';

const projectExtensions = {
  'studio.electrical': {
    schemaVersion: 2,
    dependsOn: ['model'],
    description: 'Supply roomId and a nonnegative integer outletCount.',
    validate({roomId, outletCount}, {model}) {
      return Number.isSafeInteger(outletCount) && outletCount >= 0 &&
        model.rooms.some(room => room.id === roomId);
    },
    migrations: {
      1: ({roomId, count}) => ({roomId, outletCount: count}),
    },
  },
};

const editor = await startLocalProject({
  directory: './example', projectId: 'greenhouse', port: 0, projectExtensions,
});
console.log(editor.url);
// Call await editor.close() when finished.
```

Use the same `projectExtensions` option with `createProjectStore`. Hosted applications pass `createProjectExtensions({env, projectId})` to `createProjectCoordinator` or `createProjectAppCoordinator`. Return the approved definitions for that project synchronously. If the account serves homes with different edit types, also [group their MCP catalogs](project-api.md#read-and-edit-project-extensions) by capability. With no registry the host advertises no extension writes.

Hooks must be deterministic and synchronous. They receive copies of the payload and only the named core components that exist. Return exactly `true` from validation. Declare all components that could invalidate the data. Use an empty list for independent notes. Keep the set of dependencies stable within a version. The [schema](../schemas/project-v1.json) lists valid components. Extensions cannot depend on each other.

## Save and reopen

Use [the project API](project-api.md#read-and-edit-project-extensions) to discover definitions, evaluate a batch against a revision and apply it with a fresh operation ID. A native project can create this entry with `set_extension`. The host supplies `dependsOn`.

```json
{
  "extensions": {
    "studio.electrical": {
      "schemaVersion": 2,
      "dependsOn": ["model"],
      "data": {"roomId": "seedling-room", "outletCount": 3}
    }
  }
}
```

The map holds up to 32 entries and 256 KiB of UTF-8 JSON combined. Store files separately using supported project asset paths. Payloads have no special asset retention or ID semantics. Anyone authorized to read a full project revision can see the data, including through history and backups. Never store secrets here. Public projections, source builders and room workflow providers omit the extension component. Source working copies preserve it and cannot issue extension edits.

| What the receiving build knows | What it can do |
| --- | --- |
| Exact definition | Validate the final state, including referenced core data. Repair references and change the model in one batch. Replacement and removal also require the original entry to pass validation on its original design. |
| Missing handler or different version | Read history and edit unrelated components. Preserve the entry and every declared dependency. With the example above, editing the catalog is possible. Any model change requires a compatible handler. |
| Same version with a different dependency declaration | Stop publication until the definition is corrected. |
| Unsupported core revision version | Stop and migrate a copy before use. |

An older full-state client can omit the entire map. The store carries it forward from the expected head. An ordinary full-state commit cannot replace, add or delete entries. New top-level project components require a core change. Existing unrecognized components survive trusted history imports and are preserved on subsequent saves.

## Upgrade, merge or adopt

1. **Upgrade in place.** Register the next version. Send `upgrade_extension` with the exact stored `fromVersion` on each affected branch. Each migration key is its input version and advances one step. Save the upgrade before removing the namespace or merging onto an older target. A missing step, invalid result or failed validator leaves the head unchanged. Reads never run migrations. Old revisions retain their original data.
2. **Merge design branches.** Different namespaces merge independently. Two different edits to one namespace require choosing the complete source or target entry. The coordinator checks both heads, validates the preview and repeats validation at commit. Upgrade incompatible versions on the branches before merging. An unknown entry new to the target can travel with its unchanged source dependencies. A merge or revert cannot overwrite an unsupported target entry.
3. **Adopt a feature in main.** Start by installing the same definition in main. That alone makes existing entries editable. To move the data into core, implement the core representation and an explicit translator. On a restored copy, evaluate a batch containing the translated core edits and `remove_extension` at its current version. Compare the saved design and historical reads. Publish the batch atomically on each live branch, retaining the original revisions. Keep a compatible reader for history.

A code merge never rewrites project data. Keep one writer at cutover and keep the previous build available while its data format is compatible. Use this release or a compatible successor on every writer before enabling extensions. A binary built before these safeguards cannot enforce them.
