# Short room commands with explicit rotations

**A one-character rotation marker catches a missing target.** The [local adapter](tiny-commands.mjs) uses a room-specific letter for each furniture ID. Short IDs get first choice of their initial. In this room `s` means sofa and `i` means sideboard. An unavailable mapping requires the full-ID path. The host must retain the exact authorized room for the turn and invalidate a proposal when its scope or version changes. Never reuse an old code against a newly generated map.

For the first [three-piece edit](input-cases.mjs), the agent sends one JSON object. The host keeps the request mode, identity, branch, revision and operation ID. It supplies no answers and performs no natural language parsing.

```json
{"do":["st",450,"@b",90,"cb",600],"gaps":["st",1250,"bc",1800]}
```

Read `st` as move the sofa toward the table by 450 mm, `@b` as turn the bench by 90 degrees, and `cb` as move the chair toward the bench by 600 mm. Measure the sofa–table and bench–chair gaps after all three actions, with inclusive minimums of 1,250 and 1,800 mm. The agent still specifies every ID, amount and guard.

## Structural tests

Across the three original requests and four unambiguous [additional cases](spec-holdout.mjs), every canonical example decoded to the independently specified actions and minimums. This includes the blocked request. The [probe](tiny-study.mjs) deletes one reference from each move and separately swaps each direction. Acceptance means the parser returned a well-formed proposal before any geometry checks. These artificial errors measure parser behavior, not model error rates.

| Encoding | Median command bytes | Instruction bytes | Deletions accepted | Reversals accepted |
|---|---:|---:|---:|---:|
| Full IDs in tuples | 119 | 453 | 28/28 | 14/14 |
| Letter codes, bare rotations | 63 | 561 | 28/28 | 14/14 |
| Letter codes, explicit rotations | 64 | 552 | 0/28 | 14/14 |

With bare letters a missing target turns `"st",450` into the valid rotation `"s",450`. The explicit format requires two characters, with a leading `@` for rotations. All 70 single-character deletions from the move, rotation and clearance codes were rejected. Reversing a valid pair can still change the user's intent and pass validation. Preview the expanded names and proposed changes. Keep the normal authorization, geometry, minimum and exact-head checks. The study's independent answer key is available only for testing.

Instructions are measured as the serialized JSON string, including escaping. The explicit form cuts median output by 46% but adds 99 instruction bytes before the request. These lengths cannot establish a speed gain. Reading a legend and generating a short command may trade off differently for each model. The prototype only supports whole-mm toward moves, signed whole-degree rotations and exactly two minimums.

Run `node tiny-study.mjs` and `node --test tiny-commands-check.mjs` from this directory. No deployed tools or stored designs are changed.
