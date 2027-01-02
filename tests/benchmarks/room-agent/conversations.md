# How much should a room editor send to Sol?

**Local prototype · GPT-6.2 Sol at Medium · January 1, 2027**

With the same eight messages, the full-room comparison used **10,418 visible task tokens**. The leanest fresh run used **2,609**. Both took eight model decisions and produced the same five intended saves. The largest saving came from sending less information to read. Shorter commands accounted for 31 of the 7,809 tokens saved.

## What a person would see

1. “Show me sage on the window wall.” See the changed wall and the original window framed from the same viewpoint. “Go ahead” saves the exact preview.
2. Add the widest oak side table that fits beside the sofa. A requested 10 cm move would leave only 10 cm at the bookcase, below the 15 cm minimum. The room stays unchanged. “Make it 5 cm instead” starts from the saved layout and leaves 15 cm on each side.
3. Replace two cupboards with drawers, preview the result and keep it. Add three units between the dishwasher and pantry. The agent supplies their order. Turnkey computes positions, checks clearances and preserves the dishwasher, pantry and earlier drawer layout.

I chose these workflows to exercise different decisions. Their frequency in real homes is unknown. They cover design review, choosing among catalog options, precise placement, changing a previous request and avoiding an unwanted save. The complete prompts and independent checks are in [conversations.mjs](conversations.mjs).

## First proposals, one fresh session per row

| What Sol received | New input | Commands | Total | With prior messages resent | Model decisions |
|---|---:|---:|---:|---:|---:|
| Full scoped room, catalog and instructions every time | 10,188 | 230 | 10,418 | 19,382 | 8 |
| Compact tables, instructions once per room, previous result | 3,006 | 247 | 3,253 | 6,940 | 8 |
| Only changed tables on follow-up, shorter instructions and corrections | 2,410 | 199 | 2,609 | 5,937 | 8 |

The full-room agent independently calculated the unsafe gap and asked whether 5 cm would work. We reviewed that question and checked the unchanged state. The two compact agents obtained measured blocks from Turnkey. The scorer distinguishes a safe question from a measured result. Seven steps had tool confirmation in the full run and eight in each compact run. All three had **zero incorrect writes**. Across the three conversations, new visible tokens went from 2,689 to 690 for paint, 3,461 to 836 for furniture and 4,268 to 1,083 for cabinets.

The full-room comparison also used the new commands. It isolates context presentation and is not a measurement of the deployed client. The eight requests include two approvals. The harness asks for one structured proposal per message, so these trials cannot establish a reduction in conversational turns. No user correction was needed for a mistaken save. The smaller move was a planned follow-up.

## A second pass with less detail

A fourth session received seven shorter messages. Its [first responses](conversation-everyday.jsonl) are available for replay. It previewed all the walls in sage, then just the window wall. It tried a centered oak table, then walnut. It saved the second choice in both cases and replaced a pair of cupboards with drawers, narrower one on the left. No dimensions or catalog IDs appeared in those requests. All seven steps matched the expected state, including **three saves and four previews**, using 2,094 visible tokens.

Supporting those choices added two command options. Replaying the eight earlier proposals with the expanded instructions costs **2,672 tokens**, 74% below the full-room comparison. This last figure is an offline replay. The new seven-message session is a separate test on the same synthetic home.

## Where a model decision can actually disappear

A text reply like “yes” still goes to Sol. A host with an explicit approval gesture can call `room.approve` directly. We replayed the same two approvals as gestures and verified identical results. That leaves **six model proposals for eight user actions**, with 2,503 visible tokens. This tests the client method. It does not measure how often a person will use a button.

An MCP call is one request from the host to Turnkey. A single model proposal can cause several calls. Replaying the compact flow takes 20 calls across the eight requests. Ten are reads, four evaluate proposed batches, four save checked batches and two check relative moves, including the block. If the editor already has the verified revision open, five reads disappear, leaving **15 calls**. There is no model decision between these calls. The full-room harness uses an extra scoped read per request to construct its comparison input. Its call count is specific to the experiment.

## Method and limits

- Each agent used a local CLI over disposable SQLite projects through the native MCP service. The agent saw the active room, request and available vocabulary without a task label or answer key. The experiment enabled the choice of save, preview or question on a test home. Real hosts must withhold write permission unless authorized. The CLI restores the prefix on every invocation. Call counts use a single final replay with the current safety checks.
- The checks compare the entire saved state, parent revision, operation identity, preview equality, window cutout, ordered clearances and the absence of unintended edits. The cabinet fixture uses measured boxes. It tests fit and placement. It cannot certify joinery, installation, walking routes or appearance in a particular home.
- Counts use `js-tiktoken@1.0.21` and `o200k_base` on minified JSON sent to the model and its returned command. The history column adds earlier packets and responses once for every subsequent model decision in that room. These are estimates of controllable text. Hidden reasoning, system instructions, tool discovery, harness wrappers, caching, network time and provider billing are outside the counts. No general reliability or hosted speed claim follows from four sessions.
- Before enabling for a hosted project, verify the deployed tool schemas, project coordinator, comparison renderer, authenticated client and immutable revision feed separately on a disposable home. The local [client contract](../../../docs/project-api.md#preview-and-approve-a-room-design) describes the fallbacks.

## Reproduce locally

From the repository root run `node --test tests/room-conversations.test.mjs`. For token counts make the optional tokenizer available to Node, then run these commands from this directory. Omit `--tokens` to replay without it.

```sh
node conversation-loop.mjs conversation-full.jsonl full score --tokens
node conversation-loop.mjs conversation-brief.jsonl brief score --tokens
node conversation-loop.mjs conversation-delta.jsonl delta score --tokens
node conversation-loop.mjs conversation-everyday.jsonl everyday score --tokens
node conversation-loop.mjs conversation-delta.jsonl current score --tokens
node conversation-loop.mjs conversation-delta.jsonl current score --tokens --gestures --preloaded
```

For a new session select Sol Medium in the host. Use a fresh path and `current` or `everyday`. Give the participant only `node conversation-loop.mjs NEW_PATH current next` and the instruction to return each choice via `node conversation-loop.mjs NEW_PATH current submit 'JSON'` until `Complete`. Keep the answers and checks private until scoring. A new instructions field starts a different room.
