# Benchmarks

[Sol Medium room conversations](room-agent/conversations.md) · Run `node --test tests/room-conversations.test.mjs` to replay the current benchmark locally.

[Conversational editing project brief](agent-editing.md) · Run `node tests/benchmarks/agent-turn.mjs` for the local two-bench experiment.

## Whole-house review in 0.67.0

Run `node tests/benchmarks/compiler-cache.mjs ../turnkey-0661 5 1 0 shared` against an installed 0.66.1 checkout to measure a fast preview followed by its pending strict review. The shared edit calls a function outside the deterministic direct-edit subset. The benchmark alternates order and checks output parity and builder counts.

## Large vertex edits in 0.63.0

Run `node tests/benchmarks/compiler-cache.mjs ../before 4 24 0 position` with a checkout of the earlier compiler at `38f4cbb` and its dependencies in `../before`. The last argument changes the first position coordinate of the door on each revision, so the job must see the full array. Omitting the argument selects the original paint benchmark.

Four alternating pairs on macOS ARM64 with Node 26.4.0 gave these local median times in milliseconds. Both versions reused two unchanged parts. The strict follow-up reused the exact preview's builder result. It still validated the complete scene. All strict output IDs matched clean builds. The fixture includes Git, the compiler worker and in-memory storage with no simulated delay.

| Build | Earlier compiler | 0.63.0 |
| --- | ---: | ---: |
| Deferred preview | 644 | 570 |
| Strict after preview | 439 | 423 |
| Standalone strict | 635 | 564 |
| Strict after restart | 769 | 698 |
| Clean | 1,260 | 1,200 |

## Earlier geometry cache comparison

The 0.61.0 column below refers to the intermediate performance branch at `38f4cbb`. The comparison predates the large vertex edits above.

Use Node 22.12 or later, Git and a POSIX shell. Run these commands from the current checkout with dependencies installed.

```sh
git worktree add --detach ../turnkey-0601 e52f56d
npm ci --prefix ../turnkey-0601
node tests/benchmarks/compiler-cache.mjs ../turnkey-0601 5 24 0
node tests/benchmarks/compiler-cache.mjs ../turnkey-0601 3 8 40
```

The arguments select the baseline checkout, number of paired edits, mesh scale and simulated storage delay in milliseconds per GET or PUT. A strict seed build warms both implementations. Each paired edit changes a door finish. An independent lining has a frozen material palette, and a third builder uses an ordinary incremental declaration. The order of the two versions alternates. Each version uses its own private in-memory bucket with the real coordinator, temporary Git repository, compute handler and compiler worker. The restart row replaces the compute server and all its caches while retaining the bucket. Container installation, remote Git latency, review report generation and browser rendering are outside the timer.

The fixture compares preview output IDs across versions and checks every strict output against a clean build. It counts actual builder executions and requires zero on the new review following a fast preview. Both clean paths run all three builders. Large unchanged arrays can stay outside QuickJS only for the narrowly checked material assignment case. A different shared builder can require transferring the whole document again.

Local medians on macOS ARM64 with Node 26.4.0, in milliseconds. Scale 24 uses 12.96 MB of synthetic input geometry and no added delays. Scale 8 uses 4.32 MB with 40 ms of simulated storage latency.

| Build | 0.60.1, scale 24 | 0.61.0, scale 24 | 0.60.1, scale 8 | 0.61.0, scale 8 |
| --- | ---: | ---: | ---: | ---: |
| Deferred preview | 1,043 | 438 | 639 | 439 |
| Strict after preview | 1,132 | 463 | 692 | 412 |
| Standalone strict on the same edit | 1,036 | 419 | 601 | 399 |
| Strict after process restart | 1,279 | 557 | 730 | 548 |
| Clean | 1,268 | 1,270 | 715 | 724 |

On scale 24 the first pass with prepared reuse and the preview handoff took 667 ms for a warm preview across three edits. The next pass kept unchanged geometry outside the guest for the direct material assignment and took 416 ms across three edits. The five-pair run above repeated the comparison against 0.60.1. It sent 361 bytes of builder arguments for that preview, down from 10,800,972. The strict successor used two prepared entries and one handoff. It still ran validation. These measurements do not predict the mix of eligible builders or delays in production.

## Project API, MCP and hosted builds

Compare with Turnkey 0.60.0 from a checkout with dependencies installed. The hosted fixture also needs Git and a POSIX shell.

```sh
git worktree add --detach ../turnkey-060 ae75a6f
npm ci --prefix ../turnkey-060
node tests/benchmarks/project-calls.mjs ../turnkey-060
node tests/benchmarks/hosted-builds.mjs ../turnkey-060 5 0
node tests/benchmarks/hosted-builds.mjs ../turnkey-060 5 2
```

Both scripts alternate the order of the checkouts. The following medians are from a local run on macOS with Node 26.4.0 and no simulated delay. They measure the fixture on this machine. Network traffic, production geometry and service load can change the results.

| Call | 0.60.0 (ms) | 0.60.1 (ms) | SQL statements before → after |
| --- | ---: | ---: | ---: |
| MCP list branches with access | 1.266 | 0.079 | 3 → 3 |
| MCP coordinate documentation at a revision | 0.662 | 0.089 | 7 → 2 |
| HTTP history, newest 50 revisions | 3.009 | 0.197 | 51 → 1 |
| HTTP revision neighbors at the head | 1.153 | 0.131 | 3 → 3 |
| MCP evaluate 12 wall edits | 9.382 | 1.920 | 8 → 3 |
| MCP apply one wall edit | 5.263 | 2.477 | 22 → 12 |
| MCP apply 12 wall edits | 11.438 | 2.604 | 22 → 12 |
| HTTP compare revisions | 1.989 | 0.649 | 14 → 4 |

The project script runs five warmups and 31 measured pairs per call. It times the handler through response creation with a fixed authorized actor and in-memory SQLite. Each project starts with 2,001 imported revisions, 2,001 checkpoints, 1,000 measurements and 1,000 board pins. The script compares parsed responses and the final branch snapshots. It excludes downstream preview work. The first history page returns 51 rows from SQLite including the lookahead, down from 2,051.

| Hosted build | 0.60.0 (ms) | 0.60.1 (ms) | Input uploads before → after |
| --- | ---: | ---: | ---: |
| Warm preview with deferred validation | 588 | 476 | 0 → 0 |
| Warm strict review | 653 | 513 | 0 → 0 |
| Clean review | 545 | 451 | 481 → 94 |

The hosted script runs the coordinator, private compute handler, local Git and compiler with in-memory storage. The last two arguments set the number of pairs per mode and the simulated delay in milliseconds per upload or inventory check. After one strict seed build per checkout, it compares output IDs and checks work counts across runs. The fixture uses 480 unchanged mesh documents plus one unused input that must stay private. It isolates file transfers and output handling, with no edited builders or browser rendering. Both versions read all 481 originals on every clean build. The new version eliminated 480 duplicate output files in all three modes.

## Geometry benchmark

From the Turnkey checkout with dependencies installed, run `node tests/benchmarks/geometry.mjs` to measure the current code. Pass a second checkout with its own installed dependencies to compare the two revisions on the same inputs. For example, to compare with Turnkey 0.21.3, run these commands in the checkout containing the benchmark.

```sh
git worktree add --detach ../turnkey-geometry-baseline 24a8ee0
npm ci --prefix ../turnkey-geometry-baseline
node tests/benchmarks/geometry.mjs ../turnkey-geometry-baseline
```

The script reports the baseline under `before` and this checkout under `after`. It alternates run order. All values are medians. `medianMs` measures elapsed time. When Node exposes thread CPU usage, `threadCpuMs` measures the calling thread for validation and the compiler worker for previews. Compiler CPU excludes Git subprocesses. Background load can affect elapsed times substantially.

- **Retained geometry** checks a material-only edit to an indexed mesh with 146,688 triangles. Both the old and new shapes are measured on every call.
- **Placements** moves a chair within a sparse grid of rotated chairs. One variant includes 33 walls. Outside the timed region, the benchmark introduces intersections and checks the complete ordered diagnostics against the baseline. A densely overlapping layout may still require every pair to be checked.
- **Previews** compile eight room builders with 12 independently generated spheres per room, then eight retained builders sharing a single geometry input. Each build starts a new compiler worker with no retained-part cache. The script verifies blob contents and compares the full scene, geometry hashes and room fingerprints across runs. No network, uploads, or rendering are timed.

Validation uses five warmups and 15 timed runs. Previews use one warmup and seven timed runs. A difference in output fails the run. There are no machine-dependent timing thresholds.

## Local comparison with 24a8ee0

Apple M2, Node 26.4.0. Times below are median milliseconds. The machine was busy during these runs, so use the results to compare the two builds within a row. They do not predict hosted latency.

| Workload | Elapsed before | Elapsed after |
| --- | ---: | ---: |
| Retained mesh, 146,688 triangles | 269 | 113 |
| 100 placements | 2.15 | 0.40 |
| 1,000 placements | 554 | 5.10 |
| 1,000 placements and 33 walls | 690 | 4.10 |
| 2,000 placements | 624 | 4.10 |
| Eight-room compile | 1,370 | 1,003 |
| Eight retained parts | 1,049 | 876 |

For the eight retained parts, serializing builder inputs fell from 74 to 12 ms and normalizing geometry fell from 61 to 12 ms. Serializing builder output in QuickJS took roughly 210 ms in both versions. The room build also benefited from batching Git reads. Assembly avoided reparsing 6,154,640 bytes in the room case and 6,611,512 bytes in the retained case. The output fingerprints and ordered diagnostics matched.

A second paired run tracked thread CPU under heavier load. It produced the same scene fingerprints and diagnostics. The preview rows include elapsed time separately because the worker CPU measurement excludes Git and time spent waiting.

| Workload | CPU before | CPU after | Elapsed before | Elapsed after |
| --- | ---: | ---: | ---: | ---: |
| Retained mesh, 146,688 triangles | 276 | 109 | 1,970 | 663 |
| 100 placements | 1.36 | 0.21 | 4.92 | 0.28 |
| 1,000 placements | 118 | 2.60 | 285 | 3.78 |
| 1,000 placements and 33 walls | 132 | 2.26 | 265 | 2.92 |
| 2,000 placements | 553 | 3.12 | 1,265 | 5.33 |
| Eight-room compile | 1,186 | 1,140 | 2,639 | 2,355 |
| Eight retained parts | 1,121 | 947 | 1,857 | 1,908 |

The eight-part input serialization step took 141 ms before and 24 ms after in this run. Output serialization took 345 ms before and 442 ms after. The complete retained compile was 3% slower on elapsed time despite using 16% less worker CPU. The two runs show a consistent reduction in input serialization work, with no clear improvement in end-to-end latency for retained previews.

## Navigation, camera and hosted runtime comparisons

Use two clean checkouts with their dependencies installed. The following commands use the optimization branch's benchmark drivers against the 0.26.2 implementation on main. The fixtures contain synthetic rooms and objects. No running deployment or customer checkout is needed.

```sh
git worktree add --detach ../turnkey-026 3cf501e
npm ci --prefix ../turnkey-026
npm ci
node tests/benchmarks/navigation.mjs ../turnkey-026
node tests/benchmarks/scene-reuse.mjs ../turnkey-026
node tests/benchmarks/asset-reuse.mjs ../turnkey-026
node tests/benchmarks/runtime.mjs ../turnkey-026
```

- **Navigation** alternates the order of the two implementations over 90 poses, excluding 16 warmups. At each pose the benchmark compares room selection, faded wall IDs and opacities or the exact walking destination. A moving thin divider must block travel from both directions. The measurements cover CPU work before drawing. They exclude GPU time and initial viewer construction.
- **Camera reuse** requests three angles of one unchanged four-room draft. Each of five measured runs starts with a fresh SQLite store. QuickJS actually compiles the room builders. A deterministic stand-in for image capture checks each requested angle and keeps browser startup and pixel costs out of the measurement. Separate browser tests verify the resulting JPEGs.
- **Input reuse** drives the hosted transfer handlers with in-memory object storage and real temporary job directories. Each of seven trials verifies the exact contents delivered to each job, including cold, warm, one-change and clean builds. Count bytes, reads, metadata checks and uploads. Run `node tests/benchmarks/asset-reuse.mjs` to compare the default private copies with the opt-in `immutableLinks` mode on read-only job inputs. Both modes recheck every restored digest and must report identical transfer counts. Local file timings exclude network latency.
- **Runtime setup** needs Git, tar, sha256sum and an npm cache populated by the two installs. The benchmark builds a native bundle, runs the actual container setup commands in temporary directories, checks the selected install path and imports the compiler and QuickJS. Five alternating warm-cache trials include checksumming, extraction and dependency setup. They exclude preparing the archive, downloading it, starting a container and installing OS packages. Measure those separately in staging before estimating end-to-end cold start savings.

### Local comparison with 3cf501e

These are median elapsed times for Turnkey 0.26.2 and 0.27.0 on an Apple M2 with Node 26.4.0. Compare the two builds within each row. Background load varied during the run.

| Workload | Before | After |
| --- | ---: | ---: |
| One step, 32 obstacles | 0.060 ms | 0.039 ms |
| One step, 512 obstacles | 0.486 ms | 0.179 ms |
| One step, 2,048 obstacles | 1.517 ms | 0.436 ms |
| Two substeps, 2,048 obstacles | 3.266 ms | 0.636 ms |
| Cutaway, 2 rooms | 0.128 ms | 0.120 ms |
| Cutaway, 32 rooms | 2.81 ms | 1.93 ms |
| Cutaway, 72 rooms | 12.53 ms | 5.38 ms |
| Three camera angles, simulated capture | 1,492 ms | 680 ms |
| Compiler setup with a populated npm cache | 1,148 ms | 924 ms |

The navigation outputs matched at all 90 poses in every fixture. The 72-room cutaway's 95th percentile fell from 23.94 to 10.79 ms. The two-room case was roughly unchanged at 0.34 and 0.36 ms. The three camera requests produced identical results across versions and needed one compilation instead of three.

The following transfer measurements isolate the cost of maintaining a verified cache. Each fixture uses twelve 512 KiB assets.

| Build | Uploads before → after | Data before → after | Local time before → after |
| --- | ---: | ---: | ---: |
| First build | 12 → 12 | 6 → 6 MiB | 6.38 → 12.36 ms |
| Unchanged inputs | 12 → 0 | 6 → 0 MiB | 7.45 → 7.20 ms |
| One changed asset | 12 → 1 | 6 → 0.5 MiB | 5.72 → 7.97 ms |
| Forced clean build | 12 → 12 | 6 → 6 MiB | 6.86 → 7.51 ms |

Cache hits still check object metadata and verify bytes in a private job directory. Filling the cache cost about 6 ms on this machine. The in-memory store removes the network cost of body reads and uploads, so these local timings cannot estimate the latency saved on a hosted build.

The native runtime archive grew from 0.56 MB to 22.13 MB. The new setup skipped npm in every timed run. Both extracted runtimes built a viewer bundle and loaded QuickJS. The Linux x64 release archive was 23.43 MB. Its native libraries and contents were checked on macOS. Deployment timing still depends on archive transfer, the target filesystem and the npm cache available at startup.

## Deferred preview reuse

Run `node tests/benchmarks/preview-reuse.mjs` to compare four configurations of the same compiler. It starts each builder policy with a separate empty part cache and reports the first strict build under `initialization`. Each of four successive edits changes one small shared builder's material. The benchmark runs all four configurations on every edit, rotating their order.

- `extra: 0` allows 50 independent builders with about 1.85 MB of captured inputs. `extra: 3` also allows three independent builders with inputs of 21.63, 12.50 and 10.68 MB. These builders are already warm for every timed edit. The 51 remaining jobs process about 4.6 MB in the shared runtime.
- `receipts: true` allows the draft to reuse the strict build's successful document checks for identical, verified bytes. `false` removes those checks from the draft snapshot. Both settings keep the same prepared geometry available.

The fixture contains 441 synthetic meshes totaling about 68.7 MB. The largest builder rebinds a material with a fresh UUID. Each run checks all blob hashes and compares the compiled scene and fingerprints with the other configurations for that revision. The benchmark also checks that only the intended mesh changed. A parity failure stops the run.

The timings include QuickJS, scene assembly, draft document checks and the disk-backed part cache. Inputs are in memory. They exclude checkout, worker startup, network transfers, rendering and the separate background review. `warm` includes individual elapsed times and per-field medians. Measure on an idle machine and compare within a run.

A local run on macOS ARM64 with Node 26.4.0 produced the following medians across the four edits. The initial strict builds took 4,006 ms for the 50-builder policy and 3,841 ms for the 53-builder policy.

| Prepared hits | Reused document checks | Guest output serialization (ms) | Draft compile (ms) |
| ---: | ---: | ---: | ---: |
| 50 | 0 | 1,366 | 3,302.5 |
| 50 | 440 | 1,368.5 | 3,161 |
| 53 | 0 | 125 | 517 |
| 53 | 440 | 124.5 | 379.5 |

A second run after the other tests finished gave medians of 3,258.5, 3,111.5, 517 and 376.5 ms in the same order. Reusing document checks saved about 145 ms in both configurations. It made a larger proportional difference once the expensive builders were cached. Under concurrent load, variation in individual runs was much greater than that saving.

These results assume all three large inputs are independent and unchanged after the initial build. An edit to a large builder or one of its dependencies would require rebuilding it. A project that depends on shared module state must keep those builders in the shared runtime.

### Compare compiler workers

Give the benchmark a checkout of `49a3bde` with dependencies installed to compare that release's 50-builder policy with the current 53-builder policy and reused document checks.

```sh
git worktree add --detach ../turnkey-0511 49a3bde
npm ci --prefix ../turnkey-0511
node tests/benchmarks/preview-reuse.mjs ../turnkey-0511
```

This mode writes the same fixture to a temporary Git repository and asset directory. Each measurement starts a fresh compiler worker with the default memory and time limits. It includes reading the pinned source and captured files, compiling, generating and hashing the preview, writing all 445 output files and updating the cache. The benchmark compares output IDs as well as scenes and hashes. A deliberate change to the viewer bundle will also change its output ID. Fixture creation and Git commits happen outside the timed region.

Two local trials on the same machine produced these medians across four alternating pairs of edits. The second trial ran alongside other tests. Worker CPU excludes Git subprocesses and the parent process.

| Trial | Elapsed before (ms) | Elapsed after (ms) | Worker CPU before (ms) | Worker CPU after (ms) |
| --- | ---: | ---: | ---: | ---: |
| Initial worker comparison | 3,768.5 | 747.5 | 3,556.5 | 589.5 |
| Concurrent load | 4,800 | 1,290 | 4,127.5 | 729 |

These numbers describe warm edits only. The first strict builds took 4.70 and 4.72 seconds in the initial trial and 4.83 and 6.19 seconds under concurrent load. In both trials the median final worker heap fell from 257 to 37 MiB. `peakProcessRssMiB` samples the whole process every 10 ms, including the parent and any memory retained from earlier runs. Neither measurement gives a peak heap size for the worker. Hosted transfers, browser rendering and subsequent validation can change the end-to-end speedup.

## Room still from a house preview

With Chrome installed, set `TURNKEY_SOURCE_BROWSER` to its executable and run the following command three times.

```sh
TURNKEY_BENCHMARK_STILLS=1 node --test --test-name-pattern='retained house camera' tests/source-working-copies.test.mjs
```

Each run starts with a compiled two-room house and measures two cameras. The order of the normal room preview and the `reuseHouseScene` request alternates. Both paths capture a JPEG in Chrome. The test checks the center pixel for each room and angle and counts compilations. This synthetic house has 6.3 MB of geometry and no reduced-detail textures. An initial run across six pairs gave medians of 2,846 ms for a room build and capture and 2,558 ms for capture from the house. Reuse saved all six room compilations. Browser startup and rendering still dominate.

Doubling the ornament count to 96 per room exposed a QuickJS teardown assertion during the initial house build on both 49a3bde and the experimental code. That larger fixture produced no camera timings.

## Cold preview startup and retained inputs

Run `node tests/benchmarks/cold-preview.mjs 5 4000 40 4250` from a checkout with dependencies and Git. The arguments are rounds, simulated compiler startup in milliseconds, milliseconds per storage GET/list or packet write, and time between resuming a draft and requesting the preview. For a local control use `5 0 0 0`. The script rotates five modes, with a fresh compute server for each mode and round. Each cold build is followed by a warm rebuild.

- **baseline** starts compute at preview time and reads individual originals.
- **early** moves the start to draft resume.
- **packed** uses prebuilt packets with the original startup timing.
- **both** combines the earlier start and prebuilt packets.
- **firstFill** starts early with no prebuilt packets and populates them during transfer.

The benchmark times the coordinator build call after the lead interval. It runs the private compute handler in process, a pinned local Git checkout, the compiler worker, and output persistence. A fake container and memory-backed bucket supply the delays. Prepacking at ingest is timed separately in `seedMs`. GET counts exclude metadata listings and writes. All cold variants upload the same 481 verified assets in 94 requests. A warm rebuild uploads none. The fixture uses one mesh plus 480 unused presentation alternatives totaling about 143 MB to stress input transfer. It asserts identical output IDs across all builds. Network delivery, background review and browser rendering are outside the timer. These local measurements do not predict elapsed time for a full production house.

### Local results for the 0.56.0 changes

Five rounds per mode on macOS with Node 26.4.0, using 4,000 ms startup, 40 ms storage operations and 4,250 ms lead before the preview request. Times are medians in milliseconds. Each stage has its own median.

| Mode | Cold preview | Startup wait | Input transfer | Cold GETs | Warm preview |
|---|---:|---:|---:|---:|---:|
| Baseline | 9,596 | 3,995 | 5,326 | 481 | 512 |
| Early start | 5,626 | 0 | 5,350 | 481 | 523 |
| Prebuilt packets | 5,628 | 3,991 | 1,351 | 94 | 503 |
| Both | 1,631 | 0 | 1,357 | 94 | 506 |
| Early start with first fill | 6,415 | 0 | 6,133 | 507 | 508 |

Seeding 26 packets before preview took 5,437 ms once. First fill paid for 26 packet misses, 481 original reads and 26 writes. All warm runs used zero input GETs and uploads. Median compiler time was 232 ms for both baseline and combined cold runs. With zero simulated delays and no lead, the baseline and combined cold medians were 584 and 548 ms. A request sent immediately after resume has little time to overlap startup.
