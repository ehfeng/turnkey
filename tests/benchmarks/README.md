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
