# `bench:compare`

Measures a branch against its merge base with `main`, on the subjects its `src/` changes reach. Node is measured by simulation in Docker, which repeats exactly. Bun and Deno are measured by wall clock, with base and head interleaved in each process.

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

Before measuring, it says how many pairs (subject × scenario × runtime) it selected and how long it expects. Simulation takes about 8 s for each side of a pair at 8 jobs: a few minutes for a strategy change, about 12 for the serial engine. A change to an engine or adapter also runs on Bun and Deno, whose wall clock budget can reach 40 minutes. `--subjects`, `--suites` and `--budget` shorten it, leaving more pairs inconclusive or unmeasured.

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
2. **Selecting subjects.** Each subject declares the entry-point exports or harness modules it uses. It is selected when their import closure, on either side, reaches a changed file under `src/`. A change under `src/engines/` or `src/adapters/`, or to `join-text.ts` or `partial-match-length.ts`, runs on every installed runtime, and anything else on Node.
3. **Simulating Node.** Each side of each pair runs in its own process under valgrind ([`simulation/simulate.sh`](./simulation/simulate.sh)), loading only its subject's suite, and for the algorithm suite only its harness module, so what else a side loads doesn't move its cost. V8's optimising compilers are off, and it is warmed up, then counted over one run. A pair beyond `--simulation-floor` is simulated again with optimisation on, and the report says whether the change holds, falls within `--optimised-floor` or reverses. The verdict comes from optimisation off, which repeats exactly.
4. **Wall clock.** Each process loads the base as A, a second copy of it as A′ and the head as B, checks every scenario's output on each, then measures pairs in rounds of one slice per side. The order of the sides rotates over a cycle of six rounds, so drift lands evenly. A′/A measures the noise.
5. **Verdicts.** A simulated pair is regressed or improved beyond `--simulation-floor`, and within noise otherwise. A wall clock pair is regressed or improved when the 95% interval of its B/A clears the A/A′ band, within noise when it lies inside the floor, and otherwise inconclusive. It is also inconclusive when its processes disagree, or when only one measured a whole cycle. A pair stops once its verdict is clear, or at `--max-rounds`.

## Reports

- **Markdown:** regressions, largest first, then a row per subject and runtime: geometric mean B/A, its range, allocation, and the work counters that changed (output chunks, most input held back). Counters don't vary between runs, so a change in one explains a change in time.
- **HTML:** the same, with a table per subject, a row per scenario and runtime, drawn over the A/A′ band.
- **JSON:** everything, with each pair's rounds, for the gate. `schemaVersion` changes when its shape does.

## Performance gate

The [`performance`](../../../.github/workflows/performance.yml) workflow runs `bench:compare` on every PR that changes `src/`, and [`gate.ts`](./gate.ts) judges its JSON report. It is a required check.

- **Node blocks.** A pair beyond `--simulation-floor` fails when its B/A with optimisation on is more than `simulationThreshold` above 1, or, where it wasn't simulated with optimisation on, its B/A with it off. Optimisation on repeats about as closely as off. Its own floor is wider because a change can move a tier-up into or out of the measured run, not because a figure within it is imprecise. So a step that optimisation off shows and on doesn't, such as one that follows the build's layout rather than the code, passes. An improvement fails only if optimised code pays for it beyond `--optimised-floor`. One that optimisation on measures slower within it passes, and the gate summary lists it under a note.
- **Bun and Deno only report** until `wallClock.blocking` is set. Each day, and whenever the workflow is run by hand, it compares `main` against itself and records any false verdicts. Set `wallClock.blocking` once 10 such runs, on different days, show no false verdict, inconclusive pair possibly past the threshold, unpaired pair or failed process: download their `same-code-*` artifacts and run `npm run bench:gate -- --tally <directory>`. Remove the daily schedule in the same change.
- **Nothing passes unjudged.** A pair on a blocking runtime that couldn't be measured or judged fails, even when accepted, as does a blocking runtime that isn't installed. A failed Bun or Deno setup only leaves that runtime uninstalled.
- **Accepting a regression.** A maintainer (anyone with write access) runs [`performance-accepted.yml`](../../../.github/workflows/performance-accepted.yml) with a PR's number, from the Actions tab or `gh workflow run performance-accepted.yml -f pr=<number>`, to pass the regressions its gate lists, on any PR, a fork's included; the PR summary should say why. It records a `performance-accepted (#<PR>)` status on the PR's head commit, which that PR's gate reads, and re-runs the gate once the measurement finishes. Acceptance holds only for that commit, and `-f withdraw=true` takes it back.

[`gate.json`](./gate.json) holds the thresholds and is read from the base, so a change to them applies from the next PR. [`.tool-versions`](../../../.tool-versions) pins Bun and Deno, for CI and for asdf or mise. Hosted runners have 4 CPUs, so simulation takes about twice the times above. The simulation image is built on `main` and cached for PRs.

A PR retargeted to `main` gets no check until it is pushed to, or closed and reopened.

`npm run bench:gate -- test/benchmarks/build/compare-report/report.json` applies the gate to a local report.

## Performance history

[`history/`](./history/README.md) simulates each commit on `main` that changes the package, with the public-API drivers, and publishes the charts on GitHub Pages.

## Subjects

- [`subjects/api.ts`](./subjects/api.ts): each exported strategy through each adapter, at 64 B, 1 KiB and 16 KiB chunks and as a short stream. It loads only the package's entry points. A commit from an earlier API era, in [`subjects/eras.ts`](./subjects/eras.ts), runs the same subjects through its own exports. Keep its ids stable, since the gate and history reuse it.
- [`subjects/algorithm.ts`](./subjects/algorithm.ts): each harness in [`harnesses/`](../harnesses/README.md), over the algorithm suite's [scenarios](../algorithm/scenarios.ts).
- [`subjects/regex-shapes.ts`](./subjects/regex-shapes.ts): the regex strategy over the [regex-shapes](../regex-shapes/README.md) content shapes.

A new subject implements `Subject` from [`subjects/types.ts`](./subjects/types.ts): an id that is the same on both sides, what it uses, and scenarios that can run timed and be checked once untimed.
