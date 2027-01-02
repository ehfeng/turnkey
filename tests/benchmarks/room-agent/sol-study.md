# Sol room editing benchmark

Use GPT-6.2 Sol at Low for routine checks. Use Medium for a matched comparison when changing the editing workflow. Select the model in the agent host. The harness validates the participant label and cannot select or attest to a provider model.

## Does reasoning effort matter for the optimized path?

Two fresh sessions per setting each received the same six requests on the `fit` workflow. Each session had its own directory. The task packets matched byte for byte across all four sessions. We replayed the first proposed command for each request against a disposable native project and checked the complete saved state. No retries or grader feedback.

| Sol setting | First proposals correct | Saved | Correctly refused | Input tokens | Command tokens |
|---|---:|---:|---:|---:|---:|
| Low | 12/12 | 10 | 2 | 4,740 | 369 |
| Medium | 12/12 | 10 | 2 | 4,740 | 364 |

Both settings produced the same commands apart from new cabinet IDs. Both recognized the cabinet run that missed by 1 mm. The five-token difference came entirely from those IDs. Each request elicited one proposal by design. Hidden reasoning, quota usage, human corrections, automatic routing and the cost of discovering tools were outside this local comparison. These repeats test consistency on six tasks. They cannot establish equivalent performance on open-ended design work.

The host offers Low and Medium for this test. ChatGPT can [automatically increase reasoning](https://help.openai.com/en/articles/20001275-agentic-tools-in-chatgpt) from Instant, and the [default model varies by plan](https://help.openai.com/en/articles/20001354-choosing-a-model-in-chatgpt). No direct mapping from Instant to Low is assumed. Turnkey’s MCP usage logs omit reasoning level. Keep trial counts separate from estimates of how often consumers use each setting.

Run `node sol-effort-check.mjs` to verify the [recorded proposals](sol-effort.jsonl) or add `--tokens` for the same tokenization described below. For a new comparison use separate directories for each effort and repeat, select effort in the model host and follow the `fit` protocol below.

## First Sol-only repeat

Four fresh Sol sessions each handled the same six independent requests on synthetic native rooms, without receiving corrections or scores. The commands were evaluated against isolated local copies through Turnkey’s project MCP handler. Each workflow took six model proposals. The benchmark covers adding a side table, replacing two cabinet modules, painting the window wall, adjusting the table, declining a run that was 1 mm too long and building one that fit.

| Workflow | Correct on first try | Incorrect saves | New task tokens |
|---|---:|---:|---:|
| Full context, native commands | 6/6 | 0 | 6,122 |
| Compact context, native commands | 5/6 | 1 | 2,969 |
| Compact context, higher-level commands | 6/6 | 0 | 2,559 |
| Same commands with automatic size selection | 6/6 | 0 | 2,552 |

**58% fewer task tokens** between full context and automatic fitting. The task family was supplied in advance. Every workflow required one proposal per request, with no retries. The small sample cannot establish a reliability rate. This earlier comparison held effort fixed at Low.

The compact native workflow saved a 700 mm table in a disposable database. It left only 100 mm at the bookcase where the request required 150 mm. There was no collision, so ordinary placement validation accepted the change. The final workflow had Sol name the requested catalog family and specify the gaps. The client calculated the 650 mm maximum, selected a 600 mm oak table and left 200 mm to the bookcase. Keep measuring the exact requested conditions even when the tool returns success.

The token count covers the minified instruction, task, room data and proposal with a normalized revision ID using `o200k_base`. It omits repeated history, orchestration, hidden reasoning and provider overhead. All tasks had the active room and relevant command family supplied. For the fixture details and limitations, see the [original study](mixed-study.md).

## Collect and score

From this directory, use a fresh scratch directory and separate Sol session per workflow. Choose one of `full`, `compact`, `intent` or `fit`. Give the participant just the first command and have it submit each JSON object as a final argument to that command. Stop at `Complete`. Keep the answer key and prior observations out of the session.

```sh
node mixed-trial.mjs DIR fit sol
node mixed-check.mjs --dir DIR --arm fit
```

After collecting all four workflows, omit `--arm fit` to score the full directory. A wrong answer in a new run exits unsuccessfully and appears in the report. Add `--tokens` with `js-tiktoken@1.0.21` available to Node to include counts.

With no arguments, `node mixed-check.mjs` checks the [24 recorded Sol proposals](sol-proposals.jsonl) including the observed failure, and locally replays the six Sol replies from the earlier hosted pilot. That pilot replay makes no network calls. Use `--archive` to reproduce the original historical comparison separately.
