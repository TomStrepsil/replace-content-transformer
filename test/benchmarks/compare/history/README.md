# Performance history

A chart per public subject over every commit on `main` that changes the published package, on GitHub Pages, from the first commit on. Node only.

## Points

Each point is one commit's cost for each subject and scenario of the [public-API drivers](../subjects/api.ts), simulated on Node under valgrind with optimisation off, as `bench:compare` simulates one side ([How it works](../README.md#how-it-works)). That repeats whatever machine runs it, to within a few hundred instructions where a GC lands in the measured run, so points from different runners, days and shards share one scale, with no anchor commit or calibration. The cost is in CodSpeed's own scaled units, so the page shows each series relative to a chosen commit, the latest release by default. That is a display choice, and changes nothing stored.

Before simulating, each scenario's output is checked natively in the image, as `bench:compare` does. A scenario whose output is wrong at a commit, whose check doesn't finish within 10 s, or that fails to load, gets no point, and the chart marks it, with the reason in its tooltip: before #93, for one, the Node transform split UTF-8 characters across 64 B and 1 KiB chunks, and before #94 a replacement couldn't return bytes, so the subjects whose replacement is a `ReadableStream` of bytes fail their check. Each side is built with the commit's own dependencies and peer dependencies, at the versions its lockfile resolved, so an old commit runs with the `regex-partial-match` it shipped with. A dependency its lockfile doesn't resolve is installed at its declared range, and the log says so.

A point is `history/<sha>.json` on the `gh-pages` branch: the commit, its API era, the PR that merged it, the image's Node, valgrind, context hash and architecture, each result's simulated cycles and instructions, and each subject or scenario with no result, and why. A re-run replaces the commit's record, whichever kind it was, so a commit has one, and nothing needs pruning. A commit whose published package doesn't differ from its parent's, by [`published-package-integrity.sh`](../../../../.github/scripts/published-package-integrity.sh), gets a `<sha>.package-unchanged.json` marker instead, so release commits and docs-only merges are skipped and not checked again. One whose simulation fails, in any scenario, gets `<sha>.measure-failed.json`, with the error, its place in the history, subject and PR, and a warning on the run, and isn't tried again until a rebuild or a run with `retry_failed`. The PR is looked up on GitHub before a commit is simulated, as the PR whose merge commit it is, so it doesn't depend on the commit message. That uses `GH_TOKEN` or `GITHUB_TOKEN` if set, and GitHub's unauthenticated rate limit otherwise. A lookup is tried again after a network or server error; one that still fails leaves the commit with no record, to be tried on the next run, and fails the run, so a rebuild without it isn't published. Building the page reads only the records, with no lookups.

## One image, one architecture

Points come from the simulation image of [`simulation/Dockerfile`](../simulation/Dockerfile) on `ubuntu-24.04-arm`. x64 and arm64 run different machine code, so their costs don't share a scale. The image pins its base by digest, Node, valgrind, the libraries Node loads (held, so a build that would change them fails), and the V8 and valgrind flags in [`simulate.sh`](../simulation/simulate.sh). valgrind needs libc's debug symbols at libc's own version, and Ubuntu's archive offers only the latest, so they come from Launchpad. Each point records the hash of those two files, as the image is labelled with. When the hash on `main` differs from the points', the next run simulates every commit again, so the history reflects one image, never a mix. A change of image is still marked on every chart, should points from two ever sit together.

Each point also records a hash of the benchmark files that shape its workload: the API drivers, the workers that run them and the simulation around them, found by following their imports from [`harness.ts`](./harness.ts)'s entries, and the installed `@codspeed/core` and `typescript`, which instrument the measured process and build each commit. A change to any of them simulates every commit again in the same way, so a chart never compares two workloads.

## Eras

The exports changed shape across three API eras, listed in [`subjects/eras.ts`](../subjects/eras.ts): replacement processors before v2, `SyncReplacementTransformEngine` and its async siblings in v2 and v3, and today's engines, which arrived (#120) before the byte adapters did (#90). The drivers route each era's exports onto the same subjects, chosen by what the commit exports, and in the gap between #120 and #90 run `ReplaceContentTransformer`, which still took strings, as the text transformer. A subject a commit can't express, such as a byte adapter before #90, leaves a gap in its chart. Each commit's era is decided by the engine its source declares, as the drivers decide it, so the break is marked at the commit that changed the exports, not at the release after it.

## Workflow

[`performance-history.yml`](../../../../.github/workflows/performance-history.yml):

- **On a push to `main`**, it simulates each first-parent commit that has no point or marker yet, which after a merge is the merged commit, and the whole history the first time.
- **On `workflow_dispatch`** from `main`, it does the same, with `retry_failed` also each commit whose simulation failed, or with `rebuild` every commit again, spread over `shards` runners. Points don't depend on the runner, so the shards need no overlap.
- **Publishing** copies the new points onto `gh-pages`, rebuilds `index.html` from every point, and pushes. A commit that fails is recorded as failed, so a shard fails only when it crashes, times out or can't build the simulation image, which leaves its commits with no record, to be tried on the next run. A rebuild publishes only when every shard ran to the end and no commit with a point failed, replacing the history. A change to the page means rebuilding the page, never rewriting data.

GitHub Pages has to be set to deploy from GitHub Actions: the workflow deploys `gh-pages` itself, since a push with the workflow's token doesn't trigger a Pages build.

## The page

A scenario (chunk size) filter applies to every view:

- **How much each commit changed the cost**: a column per point, against the point before it, over the scenarios with a result at both. The dot is the median scenario's change, and a line spans the lowest to the highest, on an axis that is logarithmic either side of zero. A point in a new image isn't compared.
- **Cost of each subject over time**: a chart per subject, grouped by adapter, a line per scenario relative to a chosen release.
- **Every commit measured**: a table, newest first, with each point's median, lowest and highest change and the scenario that moved most, and a row for each commit whose simulation failed, with its error.

Shaded bands mark the API eras, where a break is expected, and dashed lines a change of image, labelled with its Node and valgrind. Tooltips give the commit, the release that first shipped it (or `unreleased`), its API era and PR. Clicking a point opens its commit, and shift-clicking its PR.

## Running it locally

```bash
npm run bench:history -w test/benchmarks -- measure --out pages <sha>...
```

```bash
npm run bench:history -w test/benchmarks -- page --pages pages
```

`measure` writes points under `pages/history/`, and `page` writes `pages/index.html` from every point there. Only CI writes to `gh-pages`. Before the backfill, simulate one commit on `ubuntu-24.04-arm` and on an arm64 machine elsewhere, and compare: V8 picks instructions by the CPU features it finds, so different arm64 machines may differ, and only if they agree can a local run preview the history.
