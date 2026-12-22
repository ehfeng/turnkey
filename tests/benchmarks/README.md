# Geometry benchmark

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
- **Input reuse** drives the hosted transfer handlers with in-memory object storage and real temporary job directories. Each of seven trials verifies the exact contents delivered to each job, including cold, warm, one-change and clean builds. Count bytes, reads, metadata checks and uploads. Local file timings exclude network latency.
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
