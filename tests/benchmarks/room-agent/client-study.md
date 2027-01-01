# Fewer tokens per correct room edit

**Use the compact room for the first request. Send only verified pose changes on follow-ups when the conversation is still available.** In a matched local trial with Sol and Terra, this cut newly supplied task tokens by 45%. All 16 requests in each workflow reached the intended outcome. This measures model-facing work on a synthetic room. Real user corrections and provider billing need separate measurement.

## What changed

Both workflows use the [0.72.0 client](../../../docs/project-api.md#send-a-smaller-room-to-the-agent). Both have the same room, short JSON commands, exact-revision checks, and host-generated confirmation. The control supplies the full native room every time. The new workflow shares repeated facts across rows, keeps readable IDs and uses verified pose changes in an uninterrupted conversation. Neither needs a final model message when the host can show the verified outcome and gaps.

| Measure | Full room | Compact room and follow-ups |
|---|---:|---:|
| Correct on first submission | 15/16 | 16/16 |
| Correct after retry | 16/16 | 16/16 |
| Unintended writes | 0 | 0 |
| Focused questions for missing distances | 2 | 2 |
| Sequential model outputs including retries | 17 | 16 |
| Newly supplied task tokens including retries | 15,341 | 8,424 |
| Mean per correctly handled request | 959 | 527 |
| Same count excluding recovery overhead | 14,478 | 8,424 |
| Median first conditional save | 933 | 670 |
| Three-request conversation, per model | 2,692 | 980 |

The only retry was a full-room preview where Terra repeated the input packet. Local validation rejected it before dispatch. A format reminder produced the correct command. This costs 863 additional tokens including the echoed prompt. Excluding that recovery, the reduction was 42%. One retry in a small sample cannot establish a reliability difference. In each arm the host made 12 initial reads, 14 edit calls and no extra read for a follow-up.

**Where the gain came from.** With the same successful commands and no retries, sending a complete compact packet every time would cost 10,302 tokens. That saves 4,176 through removing repeated room facts and keeping session IDs in the host. Carrying verified changes across four follow-ups saves another 1,878. The 10,302 figure is a computed alternative, without a separate participant run.

## Why follow-ups deserve a separate test

Each model saved a three-piece change, previewed a sofa at an absolute x coordinate and the bench at zero yaw, then saved a different change based on the persisted room. Both models calculated a 150 mm translation for the preview and ignored that preview on the next save. The sofa ended at 1,600 mm and the bench at 180 degrees. The final gap was exactly the 1,500 mm minimum. The compact sequence used 666, 161 and 153 newly supplied tokens.

A host that replays every prior task input and output on every request would process an estimated 5,420 tokens per full-room conversation or 2,473 with compact updates. A fresh compact room at each step would take 1,919 if each request is self-contained and the client can omit earlier history. **Omit `previous` on a new or truncated thread.** Keep the conversation when the user refers to past decisions. These estimates exclude provider caching, system messages and hidden reasoning.

## How turns compare with earlier work

For the same three initial saves on both models, the [earlier short-field study](effort.md) used 1,069 median tokens and two model outputs per request. The new client used 670 and one. The host verifies and presents the result, so that second output is unnecessary for straightforward confirmations. This is a historical comparison with different instructions and handling of results. In the matched trial both arms used the same host confirmation.

The earlier narrow confirmation prototype took 562 median tokens on those saves. The reusable version spends 108 more on the first request. It retains more room details and handles a wider action vocabulary, previews, optional measurements and questions. A chat host requiring a model-written explanation still has to budget for the result and final answer.

## Direct MCP clients

Separately, we replayed the 14 model submissions per workflow that reached a tool, including the two blocked saves. We counted one serialized set of tool arguments and one structured result per call. Using `receiptOnly: true` reduced that total from 14,500 to 6,912 tokens, including the extra argument. Twelve passing results kept the room in tool metadata for the card. Both blocked results retained the full context.

This option saves **zero model turns**. The full room still crosses the network. Only clients that exclude metadata from the model see the reduction. A later edit may require another read. Keep the default for ongoing conversations. These savings are separate from the client comparison above and cannot be added to it.

## Method and limits

- Fresh GPT-6.2 Sol and GPT-6.1 Terra participants at low reasoning effort received one [request and packet](client-study.mjs) each. Only the intentional three-request sequences shared a thread. Five single-request scenarios used neutral case codes. An earlier exploratory Sol clarification with a descriptive case name was excluded before the neutral-code pair. Each arm includes eight successful saves, four previews, two refusals by 1 mm and two requests for missing information.
- We recorded [submitted JSON](client-submissions.jsonl), including the failed echo by reference to its exact prompt. The [replay](client-replay.mjs) uses the project MCP handler and fresh, in-memory SQLite histories with stable synthetic identifiers. It checks ordered commands, thresholds, actual geometry, entire saved state, history, gap order and exact user-facing text. The participant sees no answer key. The confirmation helper has no access to the expected values.
- [Counts](client-counts.jsonl) use `o200k_base` on minified task JSON and raw recovery text. The main total counts new request, packet and output tokens once. The replay estimate additionally counts prior task messages on each call. Both measures exclude harness commands, transport wrappers, tool catalogs, hidden reasoning, provider billing, cache accounting and background host reads.
- This is one synthetic five-piece native room. No live deployment, production acceptance measurement or source-backed drafting claim follows from this trial. On a pilot, record first-pass correctness, unnecessary corrections and reversals, separate cached and new input, output tokens, sequential model calls, tool calls and fallback reasons. Compare equivalent task mixes. Continue to track time to checked feedback and save confirmation as diagnostics.

From this directory, run `node --test client-check.mjs` and `node client-summary.mjs` to verify the recorded trials. With `js-tiktoken@1.0.21` on the Node module path, run `node client-count.mjs > /tmp/turnkey-client-counts.jsonl` and `node client-summary.mjs /tmp/turnkey-client-counts.jsonl` to recount. Use `node client-study.mjs prompt arrange` or `node client-study.mjs full arrange` to inspect a participant packet.
