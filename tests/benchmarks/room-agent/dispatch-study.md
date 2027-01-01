# Can parallel calls hide the hosted save delay?

**Keep a multi-piece edit in one guarded write.** In three pairs of overlapping write retries, both calls took a median **6.72 s** to finish. A read racing a fresh save never showed the new revision sooner than the save response. Use the checked preview during the wait and reserve receipt lookups for uncertain outcomes.

## A branch read while saving

On one private test branch, [six fresh saves](dispatch-observations.jsonl) alternated the sofa between two positions. Each used a passing evaluation, the exact observed head and a new operation ID. The client started a `list_branches` call 200, 800 or 1,400 ms after starting the write, twice per delay. Every read began while the write was outstanding. Independent checks verified the revision parent, operation, all poses and final branch head.

- The preflight check took a median 318 ms. The save call took 2,872 ms.
- All six branch reads returned the new head **after** the write returned, a median 414 ms later. The reads themselves took a median 2,329 ms.
- The median difference between revision creation and the write response was 87 ms. Only this estimate compares separate UTC clocks. Revision creation precedes durable acknowledgment.

## Two calls launched 100 ms apart

The [second experiment](dispatch-pairs.jsonl) reused two different completed operations per round. A read retrieved its operation receipt. A retry repeated the original `apply_project_edits` arguments with the same operation ID. All receipts matched and the final head was unchanged. The second call began before the first returned in all 12 pairs. Each round varied the order of the four conditions.

| First then second | First duration | Second duration | Both finished by | Second finished first |
|---|---:|---:|---:|---:|
| Read, read | 460 ms | 324 ms | 460 ms | 1/3 |
| Read, retry | 350 ms | 3,323 ms | 3,426 ms | 0/3 |
| Retry, read | 3,003 ms | 3,121 ms | 3,224 ms | 1/3 |
| Retry, retry | 3,079 ms | 6,613 ms | 6,716 ms | 0/3 |

Durations start at each call's invocation. Both-finished time starts at the first invocation and ends at the last response. Each column takes the median of three values. For two retries the second response followed the first by a median **3,507 ms**. The mixed order matters. One read started behind a retry yet finished in 324 ms while that retry took 3,003 ms.

The results are consistent with waiting somewhere on the write path. A strict queue across all tools would not explain the read that overtook a retry. The client clocks cannot identify the component responsible or distinguish scheduling, authorization and transport. These small samples cover one connector session and already completed writes. They do not establish throughput for independent fresh edits. See the [earlier isolated controls](save-path.md) for single-call comparisons.

From this directory, run `node dispatch-summary.mjs` or add `--json` to audit the groups and recompute the medians. All client times are milliseconds relative to the start of each trial. The rows omit account, home, and operation identifiers.
