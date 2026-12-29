# `bench:compare`

Measures a branch against its merge base with `main`, on the subjects its `src/` changes reach. Node is measured by simulation in Docker, which repeats to within a few hundred instructions, far inside its floor. Bun and Deno are measured by wall clock, with base and head interleaved in each process.

```bash
npm run bench:compare
npm run bench:compare -- origin/release --budget 10m
npm run bench:compare -- --all --runtimes node,bun
npm run bench:compare -- --wall-clock
```

It prints a markdown summary for the PR's Performance section, and writes `report.md`, `report.json` and `report.html` to `test/benchmarks/build/compare-report/`. A branch that changes nothing under `src/` measures nothing; `--all` measures every subject.

## Setting up simulation

Simulation runs Node under [CodSpeed](https://codspeed.io)'s fork of valgrind, locally: nothing is uploaded, and no account is needed. It needs:

- **Docker running**: Docker Desktop, Colima or Docker Engine. The first run builds a 500 MB image from [`simulation/Dockerfile`](./simulation/Dockerfile).
- **The checkout in a directory Docker shares**, since it is mounted at the same path: under your home directory, not `/tmp`. A `node_modules` linked from elsewhere, such as another worktree's, is mounted too, so it must be in such a directory as well.
- **A CPU and about 250 MB of memory per job.** Colima starts with 2 CPUs; `colima stop && colima start --cpu 8 --memory 6` gives more.

Without Docker, `--wall-clock` measures Node by wall clock too.

## How long it takes

Before measuring, it says how many pairs (subject × scenario × runtime) it selected and how long it expects. Simulation takes about 8 s for each side of a pair at 8 jobs: a few minutes for a strategy change, about 13 for the serial engine. A pair that changes beyond the floor is simulated again with optimisation on: about 13 s more for each side. A change to engine or adapter code, or to [another file whose cost varies by runtime](#how-it-works), also runs on Bun and Deno, whose wall clock budget can reach 40 minutes. `--subjects`, `--suites` and `--budget` shorten it, leaving more pairs inconclusive or unmeasured.

## Options

| Option | Default | Does |
| --- | --- | --- |
| `<base-ref>` | `origin/main` | The base is the merge base of this and the head |
| `--head <ref>` | the working tree | Measures a commit instead of the working tree |
| `--all` | | Every subject, on every installed runtime |
| `--suites api,algorithm,regex-shapes` | all | Only these suites |
| `--subjects <regex>` | | Only subjects whose id matches |
| `--runtimes node,bun,deno` | | Narrows the runtimes the change needs to these |
| `--wall-clock` | | Measures Node by wall clock, without Docker |
| `--jobs <n>` | the CPUs Docker has | Simulations run at once |
| `--simulation-floor <fraction>` | `0.005` | The smallest simulated difference treated as a change |
| `--optimised-floor <fraction>` | `0.02` | The same, simulated with optimisation on |
| `--budget <duration>` | enough for `--max-rounds` | Wall clock: total time in worker processes, such as `5m` |
| `--processes <n>` | `2` | Wall clock: processes per runtime. With 1, verdicts are provisional |
| `--slice <ms>` | `25` | Wall clock: time each side runs in each round |
| `--noise-floor <fraction>` | `0.02` | Wall clock: the smallest difference treated as more than noise |
| `--min-rounds <n>`, `--max-rounds <n>` | `6`, `24` | Wall clock: rounds per process before a pair may stop early, and at most |
| `--no-early-stop` | | Wall clock: measures every pair to `--max-rounds` |
| `--seed <n>` | random | Wall clock: replays a run's order, as its summary gives it |
| `--json`, `--markdown`, `--html <file>` | | Writes that report elsewhere |

## How it works

1. **Two builds.** The base's and the head's `src/` are each compiled with this checkout's `test/`, so a harness changed in the branch runs against both. Each side is its own module copy, using this checkout's dependencies. A harness module that loads against the head but not the base, such as one importing a file the head moved, runs on the base from the base's own `test/`, built into the base's side beside this checkout's, so that it runs the same copy of `src/` as the base's other subjects. The report and the gate name it, since a change to it counts as a change in cost. One the base has no copy of is new to the head.
2. **Selecting subjects.** Each subject declares the entry-point exports or harness modules it uses. It is selected when their import closure, on either side, reaches a changed file under `src/`. When such a file is under `src/engines/` or `src/adapters/`, or is `held-text.ts`, `join-text.ts` or `partial-match-length.ts`, whose cost is known to vary by runtime, and a subject that both sides have reaches it, the subjects run on every installed runtime, and otherwise on Node alone. A renamed file counts at both its paths. A README, a test or a module imported only for its types is in no closure, so changing one selects no subject and adds no runtime.
3. **Simulating Node.** Each side of each pair runs in its own process under valgrind ([`simulation/simulate.sh`](./simulation/simulate.sh)), loading only its subject's suite, and for the algorithm suite only its harness module, so what else a side loads doesn't move its cost. V8's optimising compilers are off, and it is warmed up, then counted over one run, leaving out what glibc's allocator (`malloc`, `free`, `calloc`, `realloc` and the like) does inside each call: that depends on the free lists the process left it before the run, which differ from one process to the next with how processes running at once are timed. Who calls it, and how often, still counts, but not the zeroing `calloc` does or the copying `realloc` does, since how much of either a call needs depends on those free lists too. Both sides get the same arguments, so the same code gives the same figures, alone or 8 at a time, except where a GC lands in the measured run: V8 formats its timing, which moves the figures by up to a few hundred instructions, far inside the floor. The verdict comes from optimisation off.
4. **Simulating with optimisation on.** A pair beyond `--simulation-floor` is simulated again with optimisation on, at each side's steady state ([`simulation/steady-state.ts`](./simulation/steady-state.ts)). V8 compiles code in batches and optimises it over thousands of runs, so a fixed warm-up measures wherever tiering happens to be, and a change in code size can move a compile into or out of the measured runs. Instead, each side is read after two warm-ups, 32 and 64 times a first warm-up that is longer the less a run costs with optimisation off, from 20 to 1,000 runs. That is long enough for TurboFan, which in the Balanced Pair scenarios takes over after a plateau of several thousand runs that two readings closer together can't tell from a steady state. A reading is the median of 5 windows of up to 10 runs, each counted as with optimisation off, so a compile or scavenge that lands in one window doesn't count. Each window follows a minor GC, which empties the young generation as a full GC would, but keeps the optimised code that a full GC throws away along with the objects it holds weakly. B/A comes from the longer warm-up, and the report says whether the change holds, falls within `--optimised-floor` or reverses. If a side's cost moves by more than 2% between the two lengths, or B/A by more than 1%, it has no steady state, and the report says so.
5. **Wall clock.** Each process loads the base as A, a second copy of it as A′ and the head as B, checks every scenario's output on each, then measures pairs in rounds of one slice per side. The order of the sides rotates over a cycle of six rounds, so drift lands evenly. A′/A measures the noise.
6. **Verdicts.** A simulated pair is regressed or improved beyond `--simulation-floor`, and within noise otherwise. A wall clock pair is regressed or improved when the 95% interval of its B/A clears the A/A′ band, within noise when it lies inside the floor, and otherwise inconclusive. It is also inconclusive when its processes disagree, or when only one measured a whole cycle. A pair stops once its verdict is clear, or at `--max-rounds`.

## Reports

- **Markdown:** regressions, largest first, then a row per subject and runtime: geometric mean B/A, its range, allocation, and the work counters that changed (output chunks, most input held back). Counters don't vary between runs, so a change in one explains a change in time.
- **HTML:** the same, with a table per subject, a row per scenario and runtime, drawn over the A/A′ band.
- **JSON:** everything, with each pair's rounds, for the gate. `schemaVersion` changes when its shape does.

## Performance gate

The [`performance`](../../../.github/workflows/performance.yml) workflow runs `bench:compare` on every PR that changes `src/`, and [`gate.ts`](./gate.ts) judges its JSON report for Node. It is a required check.

- **Node blocks.** A pair beyond `--simulation-floor` fails when its B/A with optimisation on, at its steady state, is more than `simulationThreshold` above 1, or, where it wasn't simulated with optimisation on or has no steady state there, its B/A with it off. Optimisation on repeats about as closely as off. So a step that optimisation off shows and on doesn't, such as one that follows the build's layout rather than the code, passes. An improvement fails only if optimised code pays for it beyond `--optimised-floor`. One that optimisation on measures slower within it passes, and the gate summary lists it under a note. So does a pair with no steady state, judged with optimisation off, which repeats far inside its floor, rather than by a figure that depends on how long it was warmed up.
- **Bun and Deno only report**, in a job of their own that the gate doesn't wait for. Its summary lists the regressions beyond `wallClock`'s thresholds, and none fails the PR. Wall clock on hosted runners is too noisy to block on: comparing `main` against itself 60 times over 22 days in December 2026, Bun showed a regression beyond them in 16 runs and Deno in none, and about half the pairs on each were inconclusive. So look into one on Deno, but measure one on Bun again before believing it. The `same-code` job makes that comparison on a schedule, and whenever the workflow is run by hand. To total its results, download the `same-code-*` artifacts and run `npm run bench:gate -- --tally <directory>`.
- **Nothing on Node passes unjudged.** A pair that couldn't be measured or judged there fails, even when accepted. A failed Bun or Deno setup only leaves that runtime uninstalled.
- **Accepting a regression.** A maintainer (anyone with write access) runs [`performance-accepted.yml`](../../../.github/workflows/performance-accepted.yml) with a PR's number, from the Actions tab or `gh workflow run performance-accepted.yml -f pr=<number>`, to pass the regressions its gate lists, on any PR, a fork's included; the PR summary should say why. It records a `performance-accepted (#<PR>)` status on the PR's head commit, which that PR's gate reads, and re-runs the gate once the whole run finishes, Bun and Deno included, since GitHub can't re-run one job of a run in progress. Acceptance holds only for that commit, and `-f withdraw=true` takes it back.

[`gate.json`](./gate.json) holds the thresholds. The gate reads them from the base, so a change to them applies from the next PR. [`.tool-versions`](../../../.tool-versions) pins Bun and Deno, for CI and for asdf or mise. Hosted runners have 4 CPUs, so simulation takes about twice the times above. The simulation image is built on `main` and cached for PRs. A PR that changes it builds it too, whether or not `src/` changes.

A PR retargeted to `main` gets no check until it is pushed to, or closed and reopened.

`npm run bench:gate -- test/benchmarks/build/compare-report/report.json` applies the gate to a local report.

## Performance history

[`history/`](./history/README.md) simulates each commit on `main` that changes the package, with the public-API drivers, and publishes the charts on GitHub Pages.

## Subjects

- [`subjects/api.ts`](./subjects/api.ts): each exported strategy through each adapter, at 64 B, 1 KiB and 16 KiB chunks and as a short stream. Each other shape of replacement, through `ReplaceContentStream` and `ReplaceContentTransform`, whose backpressure it reaches, with the string anchor strategy: a `Promise`, an async iterable of several strings, a generator of several strings and a `ReadableStream` of bytes, such as a `fetch` body, with the serial engine, and a `ReadableStream` of several byte chunks and `nested()` content that is searched again, finding the match one level down, with the lookahead engine. Each resolves straight away, so it measures the engine rather than a wait. It loads only the package's entry points. A commit from an earlier API era, in [`subjects/eras.ts`](./subjects/eras.ts), runs the same subjects through its own exports. Keep its ids stable, since the gate and history reuse it.
- [`subjects/algorithm.ts`](./subjects/algorithm.ts): each harness in [`harnesses/`](../harnesses/README.md), over the algorithm suite's [scenarios](../algorithm/scenarios.ts).
- [`subjects/regex-shapes.ts`](./subjects/regex-shapes.ts): the regex strategy over the [regex-shapes](../regex-shapes/README.md) content shapes.

A new subject implements `Subject` from [`subjects/types.ts`](./subjects/types.ts): an id that is the same on both sides, what it uses, and scenarios that can run timed and be checked once untimed. A check that throws or doesn't finish within 10 s, such as one that deadlocks, leaves its scenario out on that runtime, with the reason.
