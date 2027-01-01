# Starting a room read during composition

**Start when the editor has one authorized room selected.** In a local three-turn test this left a single context read for the whole conversation when a trusted host could independently confirm freshness. A live head alone is insufficient. A person can revoke access or record a decision without moving that head.

## Local MCP experiment

Each of the three [requests](input-cases.mjs) ran in its own temporary SQLite project. Preview the proposed changes, issue a separate explicitly approved conditional save, then preview another rotation on the resulting revision. The [runner](warm-study.mjs) checked the requested gaps, the saved poses and the revision used in the follow-up. All nine sequences passed. Every sequence had two evaluations and one apply.

| Policy | Context reads per sequence | Total MCP calls |
|---|---:|---:|
| Fresh context at the start of each turn | 3 | 6 |
| Start once on selection, reuse an unchanged room and then the confirmed saved context | 1 | 4 |
| No trusted versions, read on each turn and compare again before dispatch | 6 | 9 |

The third row deliberately adds a second check to catch decisions that change while an agent formulates an action. The first row measures a simpler baseline without that capability. Call counts exclude the fixture's local checks of editor state. If the client needs extra network calls to establish freshness, those costs must be included before claiming a gain. These local runs exercise the prototype's room tools, not deployed versions.

## How much initial waiting could overlap?

The [six existing hosted parallel reads](input-reads.jsonl) fetched access, documentation and room data for a known revision. Their observed median completion time was 770.5 ms. For each record the projected wait at send time is `max(0, recorded duration − lead time)`.

| Read starts before send | Projected median wait | Ready at send |
|---:|---:|---:|
| 0 ms | 770.5 ms | 0/6 |
| 500 ms | 270.5 ms | 0/6 |
| 750 ms | 35 ms | 3/6 |
| 1,000 ms | 0 ms | 5/6 |
| 1,500 ms | 0 ms | 6/6 |

These are projections from an older three-call path. They assume a known revision, unchanged scope, available access and zero extra freshness cost. Actual typing time, selection hit rate and the hosted cost of a single combined preload remain unmeasured. This saving applies only to a flow that currently waits for an initial read. It cannot be added to a benchmark that starts with a preloaded room.

## What it would take to ship

The [experiment](warm-room.mjs) wraps the existing room session SDK. An editor would call `warm()` on an explicit single-room selection, join that pending read with `open()` at prompt time and call `evaluate` or `apply` on the resulting session. Resolve explicit requests for a different room before taking this path. A camera view containing multiple rooms cannot determine the target.

The host supplies a synchronous trusted view of identity, project, branch, unique selected room, edit permission, revision and separate current access and decision versions. The fixture simulates those version signals. There is no assumption that a hosted client already has them. A disconnected or unversioned host skips background reuse. Changing the scope or signals invalidates pending commands. Only a matching confirmed save at the independently observed head can seed the next revision. Stale, incomplete, read-only and private source packets stay out of this native-edit experiment. Turnkey still authorizes each request and checks the base revision. For decisions that must be enforced atomically at commit time, a server-side guard would also be needed.

Before delivering results the prototype checks the active scope again. The only permitted head change is to the exact returned revision of a successful save. An account switch, lost access or another intervening change suppresses delivery. A write may already have committed. Keep its operation ID privately with the original requester before dispatch. Once reauthorized in the original project, that requester can recover the receipt with `get_operation_receipt` and refresh the room. Never retry under a new ID based only on a dropped response. These checks depend on the host exposing current identity and version signals. They cannot detect an unreported access or decision change.

Run `node warm-study.mjs` and `node --test warm-room-check.mjs` in this directory. Tests cover ambiguous selection, duplicate reads, a second writer, revoked access, decision drift, mismatched packets and receipt recovery after an account switch.
