# `bench:compare`

Measures a branch against its merge base with `main`, for the subjects the branch touches. Node is measured by simulation in Docker, which repeats exactly, and Bun and Deno by wall clock, with both sides interleaved in each process.

```bash
npm run bench:compare
npm run bench:compare -- origin/release --budget 10m
npm run bench:compare -- --all --runtimes node,bun
npm run bench:compare -- --wall-clock
```

It prints a markdown summary for the PR's Performance section, and writes `report.md`, `report.json` and `report.html` to `test/benchmarks/build/compare-report/`.

A branch that changes nothing under `src/` selects no subjects, so nothing is measured and the summary says so. `--all` measures every subject whatever changed, such as to try the tool out.

## Setting up simulation

Simulation runs Node under [CodSpeed](https://codspeed.io)'s fork of valgrind, which counts the instructions a run executes and estimates the cycles they take from a simulated cache. Nothing is uploaded, and no CodSpeed account is needed. It needs:

- **Docker**: [Docker Desktop](https://www.docker.com/products/docker-desktop/), [Colima](https://github.com/abiosoft/colima) or Docker Engine, running. The first run builds the image from [`simulation/Dockerfile`](./simulation/Dockerfile): Ubuntu, [valgrind-codspeed](https://github.com/CodSpeedHQ/valgrind-codspeed) and Node, about 500 MB. Later runs reuse it.
- **The checkout in a directory Docker shares.** The container mounts the checkout at the same path. Docker Desktop and Colima share your home directory by default, but not `/tmp`.
- **A CPU per job, and about 250 MB of memory each.** Jobs run one per CPU Docker has, or `--jobs`. Colima starts with 2 CPUs and 2 GiB. For more, `colima stop && colima start --cpu 8 --memory 6`.
- **No seccomp filter on the container.** It runs with `--security-opt seccomp=unconfined`, since valgrind makes system calls Docker's default profile blocks.

Without Docker, `--wall-clock` measures Node by wall clock, as it does Bun and Deno.

## How long it takes

The subjects are chosen for you: those that import, directly or not, a file under `src/` the branch changes. A change to an engine, an adapter, or a file whose cost is known to vary by runtime (`join-text.ts`, `partial-match-length.ts`) is measured on Node, Bun and Deno, and any other change on Node. Before measuring, the command says how many pairs (subject × scenario × runtime) that is, and how long it expects.

Simulation takes about 8 s for each side of each pair, at 8 jobs; the 112 pairs of the API suite took 4 minutes. A pair that changes beyond the floor is simulated again with optimisation on. Wall clock is given a budget: enough for every pair to run to `--max-rounds` in every process. A pair stops sooner once its verdict is clear, which for most pairs is after one cycle in each process, so it usually takes less than the budget.

| A change to | Pairs | Node, simulated at 8 jobs | Bun and Deno, wall clock budget |
| --- | --- | --- | --- |
| `src/adapters/node/transform.ts` | 16 on each of 3 runtimes | under 1 min | 2 min |
| `src/search-strategies/balanced-pair/search-strategy.ts` | 80 on Node | about 3 min | |
| `src/search-strategies/regex/search-strategy.ts` | 92 on Node | about 3 min | |
| `src/adapters/web/text-transformer.ts` | 48 on each of 3 runtimes | about 2 min | 6 min |
| `src/search-strategies/looped-indexOf-anchored/search-strategy.ts` | 188 on Node | about 6 min | |
| `src/search-strategies/held-text.ts` | 280 on Node | about 9 min | |
| `src/engines/serial-transform-engine.ts` | 344 on each of 3 runtimes | about 12 min | 42 min |

For a long one, `--subjects` or `--suites` narrows it to the subjects the change is about, and `--budget` caps the wall clock part, at the cost of more pairs left inconclusive or unmeasured.

## Options

| Option | Default | Does |
| --- | --- | --- |
| `<base-ref>` | `origin/main` | The base is the merge base of this and the head |
| `--head <ref>` | the working tree | Measures a commit instead of the working tree |
| `--all` | | Every subject, on every installed runtime, whatever changed |
| `--suites api,algorithm,regex-shapes` | all | Only these suites |
| `--subjects <regex>` | | Only subjects whose id matches |
| `--runtimes node,bun,deno` | | Narrows the runtimes the change needs to these |
| `--wall-clock` | | Measures Node by wall clock, without Docker, as Bun and Deno are |
| `--jobs <n>` | the CPUs Docker has | Simulations run at once |
| `--simulation-floor <fraction>` | `0.005` | The smallest simulated difference treated as a change, with optimisation off |
| `--optimised-floor <fraction>` | `0.02` | The same, for the simulation again with optimisation on |
| `--budget <duration>` | enough for `--max-rounds` | Wall clock: time in the worker processes in all, such as `300s`, `5m` or `1h`, including their loading, checking and allocation sampling. Building the sides isn't counted. Every scenario is checked even once the budget is spent, so a short budget over many subjects can run over. When the budget can't measure `--min-rounds` of every pair in every process, the command says so before measuring, with the least it would take |
| `--processes <n>` | `2` | Wall clock: processes per runtime. With 1, nothing can disagree with a process that ran one side slow or fast throughout, so the run and its summary warn that the verdicts are provisional |
| `--slice <ms>` | `25` | Wall clock: time each side runs for in each round |
| `--noise-floor <fraction>` | `0.02` | Wall clock: the smallest difference treated as more than noise |
| `--min-rounds <n>` | `6` | Wall clock: rounds each process measures of a pair before it can stop early, rounded up to whole cycles of six |
| `--max-rounds <n>` | `24` | Wall clock: rounds each process measures of a pair at most, rounded up to whole cycles of six. A pair whose verdict isn't clear by then is inconclusive |
| `--no-early-stop` | | Wall clock: measures every pair to `--max-rounds`, or until the budget is spent |
| `--seed <n>` | random | Wall clock: the first process's seed for shuffling the sides and the pairs. Each later process adds one. The summary gives it, so a run's order can be replayed |
| `--json`, `--markdown`, `--html <file>` | | Writes that report somewhere else, relative to where `npm` was run |

## How it works

1. **Two builds.** The base is the merge base of `<base-ref>` and the head. Each side's `src/`, taken from git for a commit or copied from the working tree, is compiled with this checkout's `test/`, including the harnesses and subjects, by `tsc` without type checking, into `test/benchmarks/build/compare-sides/`. So both sides run as `lib/esm` would, not through a transpiler, and a harness refined in the branch runs against both. Both sides use the dependencies installed in this checkout, so a dependency bump isn't measured, but each side has its own copy, so the sides share no module instance. A harness module, suite or entry point that doesn't load against one side, or a public export a side doesn't have, is reported as new or removed, with the error where there is one, and a side that doesn't load at all as invalid.
2. **Selecting subjects.** Each subject lists what it uses: exports of the package's entry points, or harness modules. A subject is selected when the import closure of what it uses, on either side's own sources, includes a file under `src/` changed since the base, committed or not, and so is every subject only one side has. Changes outside `src/` select nothing, since both sides run this checkout's copies, and with none under `src/` nothing is built. Named imports are followed to the file that declares them, so a change to one strategy doesn't select another's subjects through the barrels, and type-only imports are left out. The barrels a name is imported through are included, but not one it passes through by `export *`. Subjects run on every installed runtime when a changed file is under `src/adapters/` or `src/engines/`, or is `join-text.ts` or `partial-match-length.ts`, whose costs are known to vary by runtime. Otherwise they run on Node. `--runtimes` narrows that choice. A runtime the change needs that isn't installed is named in the summary as not measured.
3. **Simulating Node.** One container runs from the image, with the checkout mounted at the same path. In it, Node first loads both sides natively, checks every scenario's output on each, counts the work and samples allocation, as a wall clock worker does before measuring. Then each side of each pair runs in its own process under valgrind ([`simulation/simulate.sh`](./simulation/simulate.sh)), with V8's optimising compilers off, as CodSpeed runs it, and with fixed seeds and a predictable collector. The [worker](./simulation/worker.ts) loads one side, runs the scenario 7 times to warm it up, collects garbage, and runs it once between CodSpeed's instrumentation hooks, so only that run is counted. The cost is CodSpeed's cycle estimate, in its own scaled units, so only B/A means anything. A process per side and scenario is needed: run after another in one process, a scenario measured up to 13% apart (50% on short streams) from the same scenario run alone, with optimisation off. Run alone, a scenario repeats within 0.06% (0.24% on short streams), and identical code on both sides gives B/A within 0.0001% of 1.
4. **Simulating again with optimisation on.** A pair whose B/A lies beyond `--simulation-floor` is simulated again with V8's optimising compilers on, warmed up over 20 runs and measured over 10, since optimised code can make a difference matter less or not at all. Across two deliberate changes, the two modes agreed (a correlation of 0.86 and 0.89 over 107 scenarios), and over #160's 104 scenarios, 68 of the 81 that rose by over 1% with optimisation off also rose by over 0.5% with it on; the Node transform's scenarios were where optimisation most often took the difference away. Optimised figures are noisier, since a change can move when a function tiers up: unrelated scenarios moved by up to 2%, hence the wider `--optimised-floor`. The report says whether the change holds with optimisation on, is within that floor, or reverses. One within that floor may matter less once optimised. The verdict still comes from optimisation off, which repeats exactly.
5. **Interleaving, by wall clock.** Each worker process loads three module copies: the base as A, a second copy of it as A′, and the head as B. Before measuring, it runs every scenario on each, checking the output of the timed path and of a run that counts the work. Then it measures each pair in rounds, one slice per side with mitata's `measure()`, taking the slice's median time per run, a whole cycle of rounds (below) at each visit to a pair. The pairs an earlier process measured go first, so that their verdicts can be checked across processes, then the rest, each group in a shuffled order. Runs under mitata's batching threshold of 65 µs are timed in batches small enough that a slice still lasts about `--slice`. The sides are shuffled per process, then run in a cycle of six orders, one per round. Over a cycle, each side takes each position twice and follows each other side twice, so that drift, and whatever one slice leaves for the next, such as garbage to collect, land evenly on each side. Fixing the order instead, even reversed every other round, keeps one side in the middle, and on Bun that alone moved one side against the others by up to 8%. Processes run one after another, each runtime's in turn, and runtimes always run in separate processes. Each process gets an equal share of the budget left, counted from its start, and one that finishes early leaves the rest to the ones after it. A process that fails is listed in the report, and the others carry on.
6. **Stopping, by wall clock.** A pair stops once the 95% confidence interval of its B/A ratio, over its rounds in this and earlier processes on the runtime, lies wholly outside the A/A′ band (the noise floor, widened to cover A′/A's interval), or wholly inside the noise floor widened only as far as A′/A's estimate, so that a noisy A′ doesn't stretch it. Only whole cycles count: rounds after a process's last whole cycle are left out, and a pair no process measured a whole cycle of is reported as unmeasured. In a run over 1,776 pairs with a 5 minute budget, each pair got one or two rounds, and those gave 5 false regressions on identical code, of up to 58% on Node, since a round or two can't balance the order of the sides. Each process that has measured a whole cycle of the pair must also agree: its own B/A estimate must lie where the pooled verdict puts it. A side can run slow or fast throughout one process, and A′ can't see it when it's B, so one process can't decide a verdict on its own: a verdict needs whole cycles from two processes, or from the one with `--processes 1`, and the report counts the pairs that got only one. Measured in one process each, the same 5 minute run gave 23 false verdicts on identical code, 20 of them on Bun. A pair stops only at the end of a cycle, and each process measures `--min-rounds` of its own first, so every process contributes. A process whose budget runs out finishes the cycle under way, so it can run over by up to 18 slices. The pairs left share the time that remains. The interval is checked after every cycle, so a pair that only just clears the band can be a false verdict, more often among many pairs. A pair also stops at `--max-rounds`, inconclusive if its verdict isn't clear by then. Without that cap, sampling narrows the interval until it resolves whatever small, steady offset B and A′ have in a process: run for 30 minutes, the 92 pairs a regex strategy change selects gave 5 false improvements on identical code, of 2.1% to 2.3% against a 2% floor, after 366 to 2,532 rounds each.
7. **Classifying.** A simulated pair is regressed or improved when its B/A lies beyond `--simulation-floor`, and within noise otherwise: it repeats exactly, so it has no interval. A pair measured by wall clock is regressed or improved (B/A wholly outside the A/A′ band), within noise (wholly inside the floor widened to A′/A's estimate), or inconclusive. Rounds are pooled across processes as one sample, and a pair whose processes disagree is inconclusive, listed with each process's B/A. With `--processes 1` there is nothing to disagree with, so a verdict rests on that one process. A′/A measuring apart beyond the floor means the two sides affect each other in one process, and the report says so.

## Reports

- **Markdown:** the regressions beyond noise, largest first, with the scenario named, and for a simulated one, its B/A with optimisation on. Then pairs whose processes disagree, subjects that improve on one runtime and regress on another, then a row per subject and runtime, simulated rows labelled as such, with the geometric mean B/A over its scenarios, its range with the scenario at each end, allocation B/A, and the work counters that changed: output chunks, and the most input held back at once. Counters don't vary between runs, so a change in one explains a change in time.
- **HTML:** the markdown summary, then a table per subject, with a row per scenario and runtime, the runtimes grouped under each scenario: B/A with its interval over the shaded A/A′ band, or simulated B/A over the shaded floor and its B/A with optimisation on, A and B bars of time or simulated cost, and each side's allocation and counters.
- **JSON:** everything above, with each pair's rounds, for the performance gate (#164) and history (#165). `schemaVersion` changes when its shape does.

Allocation is the median heap growth over one run, measured apart from the timed rounds, in the first process on each runtime to finish, on Node and Deno. Simulated, it is measured in the native check run in the image. It is left out for the pairs reached after the process's budget is spent. Bun shows "–": JavaScriptCore's heap size changes only at collections, and `bun:jsc`'s `memoryUsage()`, which mitata uses, counts the allocator's pages, which a repeated run reuses, so its growth settles to 0. The input held back is sampled after each chunk is written, not during one.

## Subjects

- [`subjects/api.ts`](./subjects/api.ts): each exported strategy through each adapter, with `SerialTransformEngine`, and the string anchor strategy with `LookaheadTransformEngine`, at 64 B, 1 KiB and 16 KiB chunks and as a short stream. The adapters include the text transformer behind `TextDecoderStream` and `TextEncoderStream`, and the reverse. It loads only the package's entry points, so the performance gate (#164) and history (#165) can reuse it, and the runtime suite's web adapter groups run it. Keep its ids stable.
- [`subjects/algorithm.ts`](./subjects/algorithm.ts): each harness in [`harnesses/`](../harnesses/README.md), over the algorithm suite's [scenarios](../algorithm/scenarios.ts).
- [`subjects/regex-shapes.ts`](./subjects/regex-shapes.ts): the regex strategy over the [regex-shapes](../regex-shapes/README.md) content shapes, a subject per boundary behaviour.

The partial-match-length, join-text and lookahead-engine suites measure internals and design alternatives rather than a change's effect, and aren't run.

A new subject implements `Subject` from [`subjects/types.ts`](./subjects/types.ts): an id that is the same on both sides, what it uses, and scenarios that can run timed and be checked once untimed.
