import { sameImage, type Failure, type Point } from "./point.ts";

export interface Marker {
  sha: string;
  kind: "era" | "image";
  text: string;
}

export interface SeriesPoint {
  sha: string;
  position: number;
  release: string;
  era: string;
  pr?: number;
  cycles: number;
  instructions: number;
}

export interface Chart {
  subject: string;
  adapter: string;
  title: string;
  series: { scenario: string; points: SeriesPoint[] }[];
  gaps: { sha: string; position: number; scenario?: string; reason: string }[];
}

export interface ReleaseTag {
  tag: string;
  /** The tagged commit's place in the first-parent history. */
  position: number;
}

export interface Release {
  tag: string;
  /** The last point at or before the release, in first-parent order. */
  sha: string;
  position: number;
}

const IMAGE_HASH_LENGTH = 7;
const UNRELEASED = "unreleased";
const imageOf = ({ image }: Point) => `Node ${image.node}, valgrind ${image.valgrind}, image ${image.context.slice(0, IMAGE_HASH_LENGTH)}`;

/** The points in first-parent order. */
export const ordered = (points: Point[]) => points.toSorted((x, y) => x.commit.position - y.commit.position);

/** Where the API era changes, at the commit that changed the exports, an expected break, and where the simulation image changes. */
export function markersOf(points: Point[]): Marker[] {
  return points.flatMap((point, index) => {
    const previous = points[index - 1];
    if (!previous) return [];
    return [
      ...(point.commit.era !== previous.commit.era ? [{ sha: point.commit.sha, kind: "era" as const, text: `${point.commit.era} API` }] : []),
      ...(!sameImage(point.image, previous.image) ? [{ sha: point.commit.sha, kind: "image" as const, text: imageOf(point) }] : [])
    ];
  });
}

/** The release that first ships the package at `position`, the oldest at or after it, from `releases` newest first. */
export const releaseOf = (position: number, releases: ReleaseTag[]) => releases.findLast((release) => release.position >= position)?.tag ?? UNRELEASED;

/** A chart per subject, a series per scenario, and where the subject has no point, and why. */
export function chartsOf(points: Point[], releases: ReleaseTag[]): Chart[] {
  const subjects = new Set(points.flatMap(({ results, gaps }) => [...results.map(({ subject }) => subject), ...gaps.map(({ subject }) => subject)]));
  return [...subjects]
    .filter((subject) => points.some(({ results }) => results.some((result) => result.subject === subject)))
    .map((subject) => {
      const [, strategy = "", adapter = "", engine = ""] = subject.split("/");
      const rows = points.flatMap((point) => point.results.filter((result) => result.subject === subject).map((result) => ({ point, result })));
      return {
        subject,
        adapter,
        title: `${strategy}, ${engine}`,
        series: [...Map.groupBy(rows, ({ result }) => result.scenario)].map(([scenario, group]) => ({
          scenario,
          points: group.map(({ point: { commit }, result }) => ({
            sha: commit.sha,
            position: commit.position,
            release: releaseOf(commit.position, releases),
            era: commit.era,
            ...(commit.pr && { pr: commit.pr }),
            cycles: result.cycles,
            instructions: result.instructions
          }))
        })),
        gaps: points.flatMap(({ commit, gaps }) =>
          gaps
            .filter((gap) => gap.subject === subject && gap.reason === "invalid")
            .map(({ scenario, detail }) => ({ sha: commit.sha, position: commit.position, ...(scenario && { scenario }), reason: detail ?? "its output was wrong" }))
        )
      };
    })
    .toSorted((x, y) => x.adapter.localeCompare(y.adapter) || x.title.localeCompare(y.title));
}

export interface ScenarioChange {
  subject: string;
  scenario: string;
  /** The cost's fractional change from the point before: 0.1 is 10% costlier. */
  change: number;
}

export interface CommitChange {
  sha: string;
  position: number;
  release: string;
  era: string;
  subject: string;
  pr?: number;
  /** The point compared with, absent when the commit isn't compared: the first point, or the first in a new simulation image. */
  since?: string;
  uncompared?: "first" | "image";
  changes: ScenarioChange[];
}

/** For each point, how each scenario's cost moved from the point before it, over the scenarios with a result at both. */
export function changesOf(points: Point[], releases: ReleaseTag[]): CommitChange[] {
  return points.map((point, index) => {
    const { sha, position, era, subject, pr } = point.commit;
    const commit = { sha, position, release: releaseOf(position, releases), era, subject, ...(pr && { pr }) };
    const previous = points[index - 1];
    if (!previous) return { ...commit, uncompared: "first", changes: [] };
    if (!sameImage(point.image, previous.image)) return { ...commit, uncompared: "image", changes: [] };
    const before = new Map(previous.results.map((result) => [`${result.subject}\0${result.scenario}`, result.cycles]));
    const changes = point.results.flatMap(({ subject, scenario, cycles }) => {
      const cyclesBefore = before.get(`${subject}\0${scenario}`);
      return cyclesBefore === undefined ? [] : [{ subject, scenario, change: cycles / cyclesBefore - 1 }];
    });
    return { ...commit, since: previous.commit.sha, changes };
  });
}

/** Each release, newest first, at the last point at or before it. */
export function releasePoints(points: Point[], releases: ReleaseTag[]): Release[] {
  return releases.flatMap(({ tag, position }) => {
    const point = points.findLast(({ commit }) => commit.position <= position);
    return point ? [{ tag, sha: point.commit.sha, position: point.commit.position }] : [];
  });
}

const CLIENT = String.raw`
import { Chart, registerables } from "https://esm.sh/chart.js@4.4.0";
Chart.register(...registerables);
const { charts, changes, failures, markers, commits, latestScenarios, releases, repository } = JSON.parse(document.getElementById("data").textContent);
const order = new Map(commits.map((commit, index) => [commit.sha, index]));
const scenarios = [...new Set([...latestScenarios, ...charts.flatMap((chart) => chart.series.map((series) => series.scenario))])];
const SERIES_COLOURS = ["--series-1", "--series-2", "--series-3", "--series-4", "--series-5", "--series-6"];
const NOTICEABLE = 0.01;
const CHANGE_TICKS = [-0.75, -0.5, -0.2, -0.05, 0, 0.05, 0.2, 0.5, 1, 2];
const LEAST_CHANGE_SHOWN = 0.05;
const CHANGE_SPREAD = 8;
const shown = new Set(scenarios);
let referencePosition = releases[0]?.position ?? 0;

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const colourOf = (scenario) => css(SERIES_COLOURS[scenarios.indexOf(scenario) % SERIES_COLOURS.length]);
const short = (sha) => sha.slice(0, 7);
const labelOf = (index) => {
  const commit = commits[index];
  return commit ? (commit.pr ? "#" + commit.pr : short(commit.sha)) : "";
};
const percent = new Intl.NumberFormat("en", { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: "exceptZero" });
const ratio = new Intl.NumberFormat("en", { maximumFractionDigits: 3 });
const wholePercent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 0, signDisplay: "exceptZero" });
const toneOf = (change) => (change > NOTICEABLE ? "costlier" : change < -NOTICEABLE ? "cheaper" : "flat");
const toneColour = (change) => css({ costlier: "--bad", cheaper: "--ok", flat: "--neutral" }[toneOf(change)]);
const scenarioLabel = ({ subject, scenario }) => subject.replace(/^api\//, "").replaceAll("/", " · ") + ", " + scenario;
const towardsChange = (change) => Math.sign(change) * Math.log1p(Math.abs(Math.log1p(change)) * CHANGE_SPREAD);
const fromChange = (value) => Math.exp(Math.sign(value) * Math.expm1(Math.abs(value)) / CHANGE_SPREAD) - 1;
const open = (event, target) => {
  const toPr = event.native.shiftKey && target.pr;
  window.open(toPr ? repository + "/pull/" + target.pr : repository + "/commit/" + target.sha, "_blank");
};

const select = document.getElementById("reference");
for (const release of releases) select.append(new Option(release.tag + " (" + short(release.sha) + ")", String(release.position)));
select.append(new Option("the first point of each series", "0"));
select.addEventListener("change", () => {
  referencePosition = Number(select.value);
  renderSubjects();
});

for (const scenario of scenarios) {
  const label = document.createElement("label");
  const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: true });
  box.addEventListener("change", () => {
    box.checked ? shown.add(scenario) : shown.delete(scenario);
    render();
  });
  label.append(box, " " + scenario);
  document.getElementById("scenarios").append(label);
}

function summaryOf(commit) {
  const moves = commit.changes.filter((move) => shown.has(move.scenario)).toSorted((x, y) => x.change - y.change);
  if (moves.length === 0) return undefined;
  const middle = Math.floor(moves.length / 2);
  const median = moves.length % 2 ? moves[middle].change : (moves[middle - 1].change + moves[middle].change) / 2;
  const largest = moves.reduce((best, move) => (Math.abs(move.change) > Math.abs(best.change) ? move : best));
  return { count: moves.length, median, lowest: moves[0].change, highest: moves.at(-1).change, largest };
}

const eraBands = {
  id: "eraBands",
  beforeDatasetsDraw(chart) {
    const { ctx, chartArea, scales } = chart;
    const starts = [{ index: 0, text: commits[0]?.era + " API" }, ...markers.filter((marker) => marker.kind === "era").map((marker) => ({ index: order.get(marker.sha), text: marker.text }))];
    starts.forEach((start, band) => {
      const end = starts[band + 1]?.index ?? commits.length;
      const left = Math.max(chartArea.left, scales.x.getPixelForValue(start.index - 0.5));
      const right = Math.min(chartArea.right, scales.x.getPixelForValue(end - 0.5));
      if (right <= left) return;
      ctx.save();
      if (band % 2 === 0) {
        ctx.fillStyle = css("--band");
        ctx.fillRect(left, chartArea.top, right - left, chartArea.bottom - chartArea.top);
      }
      ctx.fillStyle = css("--muted");
      ctx.font = "500 11px " + css("--sans");
      ctx.fillText(start.text, left + 4, chartArea.top + 12);
      ctx.restore();
    });
    for (const marker of markers.filter((marker) => marker.kind === "image")) {
      const x = scales.x.getPixelForValue(order.get(marker.sha) - 0.5);
      if (x < chartArea.left || x > chartArea.right) continue;
      ctx.save();
      ctx.strokeStyle = css("--muted");
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x, chartArea.top);
      ctx.lineTo(x, chartArea.bottom);
      ctx.stroke();
      ctx.fillStyle = css("--muted");
      ctx.font = "500 11px " + css("--sans");
      ctx.fillText(marker.text, x + 4, chartArea.bottom - 6);
      ctx.restore();
    }
  }
};

const ranges = {
  id: "ranges",
  beforeDatasetsDraw(chart) {
    const { ctx, scales } = chart;
    for (const { x, summary } of chart.data.datasets[0].data) {
      ctx.save();
      ctx.strokeStyle = toneColour(summary.median);
      ctx.lineWidth = 2;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(scales.x.getPixelForValue(x), scales.y.getPixelForValue(towardsChange(summary.lowest)));
      ctx.lineTo(scales.x.getPixelForValue(x), scales.y.getPixelForValue(towardsChange(summary.highest)));
      ctx.stroke();
      ctx.restore();
    }
  }
};

const commitAxis = () => ({
  type: "linear",
  min: -0.5,
  max: commits.length - 0.5,
  grid: { display: false },
  afterBuildTicks: (axis) => {
    axis.ticks = Array.from(commits, (_, index) => ({ value: index }));
  },
  ticks: { autoSkip: true, maxRotation: 0, callback: (value) => labelOf(value) }
});

function themeCharts() {
  Chart.defaults.color = css("--muted");
  Chart.defaults.borderColor = css("--grid");
  Chart.defaults.font.family = css("--sans");
}

let changesChart;
function renderChanges() {
  changesChart?.destroy();
  const compared = changes.flatMap((commit) => {
    const summary = summaryOf(commit);
    return summary ? [{ x: order.get(commit.sha), y: towardsChange(summary.median), commit, summary }] : [];
  });
  const low = Math.min(-LEAST_CHANGE_SHOWN, ...compared.map(({ summary }) => summary.lowest));
  const high = Math.max(LEAST_CHANGE_SHOWN, ...compared.map(({ summary }) => summary.highest));
  const ticks = CHANGE_TICKS.filter((tick) => tick >= low && tick <= high);
  changesChart = new Chart(document.getElementById("changes-chart"), {
    type: "scatter",
    data: {
      datasets: [{
        data: compared,
        pointRadius: 4,
        pointHoverRadius: 6,
        pointBackgroundColor: (context) => toneColour(context.raw?.summary.median ?? 0),
        pointBorderWidth: 0
      }]
    },
    options: {
      parsing: false,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: "nearest", axis: "x", intersect: false },
      scales: {
        x: commitAxis(),
        y: {
          min: towardsChange(low) * 1.05,
          max: towardsChange(high) * 1.05,
          afterBuildTicks: (axis) => {
            axis.ticks = ticks.map((tick) => ({ value: towardsChange(tick) }));
          },
          ticks: { callback: (value) => (value === 0 ? "0" : wholePercent.format(fromChange(value))) },
          grid: { color: (context) => (context.tick?.value === 0 ? css("--muted") : css("--grid")) },
          title: { display: true, text: "change from the commit before" }
        }
      },
      onClick: (event, elements, chart) => {
        const element = elements[0];
        if (element) open(event, chart.data.datasets[0].data[element.index].commit);
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          displayColors: false,
          callbacks: {
            title: (items) => items[0].raw.commit.subject,
            label: ({ raw: { commit, summary } }) => [
              short(commit.sha) + " · " + commit.release + " · " + commit.era + " API",
              "Median " + percent.format(summary.median) + ", from " + percent.format(summary.lowest) + " to " + percent.format(summary.highest) + ", over " + summary.count + " scenarios",
              "Largest: " + percent.format(summary.largest.change) + ", " + scenarioLabel(summary.largest),
              "Since " + short(commit.since),
              "Click for the commit" + (commit.pr ? ", shift-click for #" + commit.pr : "")
            ]
          }
        }
      }
    },
    plugins: [eraBands, ranges]
  });
}

function referenceOf(points) {
  return points.findLast((p) => p.position <= referencePosition) ?? points[0];
}

const subjectCharts = [];
function renderSubjects() {
  for (const instance of subjectCharts.splice(0)) instance.destroy();
  const root = document.getElementById("charts");
  root.replaceChildren();
  for (const [adapter, forAdapter] of Map.groupBy(charts, (chart) => chart.adapter)) {
    root.append(Object.assign(document.createElement("h3"), { textContent: adapter }));
    const grid = Object.assign(document.createElement("div"), { className: "grid" });
    root.append(grid);
    for (const chart of forAdapter) {
      const card = Object.assign(document.createElement("div"), { className: "card" });
      const box = Object.assign(document.createElement("div"), { className: "chart-box" });
      const canvas = document.createElement("canvas");
      box.append(canvas);
      card.append(Object.assign(document.createElement("h4"), { textContent: chart.title }), box);
      grid.append(card);
      const series = chart.series.filter((s) => shown.has(s.scenario)).toSorted((x, y) => scenarios.indexOf(x.scenario) - scenarios.indexOf(y.scenario));
      const gaps = chart.gaps.filter((gap) => !gap.scenario || shown.has(gap.scenario));
      subjectCharts.push(new Chart(canvas, {
        type: "line",
        data: {
          datasets: [
            ...series.map((s) => {
              const reference = referenceOf(s.points);
              return {
                label: s.scenario,
                data: s.points.map((p) => ({ x: order.get(p.sha), y: p.cycles / reference.cycles, point: p, reference })),
                borderColor: colourOf(s.scenario),
                backgroundColor: colourOf(s.scenario),
                borderWidth: 1.75,
                pointRadius: 2
              };
            }),
            ...(gaps.length > 0 ? [{
              label: "no point",
              type: "scatter",
              data: gaps.map((gap) => ({ x: order.get(gap.sha), y: 1, gap })),
              pointStyle: "crossRot",
              pointRadius: 6,
              borderColor: css("--bad")
            }] : [])
          ]
        },
        options: {
          parsing: false,
          maintainAspectRatio: false,
          animation: false,
          scales: {
            x: commitAxis(),
            y: {
              ticks: { callback: (value) => ratio.format(value) + "×" },
              grid: { color: (context) => (context.tick?.value === 1 ? css("--muted") : css("--grid")) }
            }
          },
          onClick: (event, elements, instance) => {
            const element = elements[0];
            if (!element) return;
            const raw = instance.data.datasets[element.datasetIndex].data[element.index];
            open(event, raw.point ?? { ...raw.gap, pr: commits[order.get(raw.gap.sha)].pr });
          },
          plugins: {
            legend: { labels: { boxWidth: 14, boxHeight: 3 } },
            tooltip: {
              callbacks: {
                label: (item) => {
                  if (item.raw.gap) return ["No point at " + short(item.raw.gap.sha) + (item.raw.gap.scenario ? ", " + item.raw.gap.scenario : ""), item.raw.gap.reason];
                  const p = item.raw.point;
                  return [
                    item.dataset.label + ": " + item.raw.y.toFixed(4) + "× " + short(item.raw.reference.sha) + "'s cost",
                    short(p.sha) + " " + p.release + ", " + p.era + " API" + (p.pr ? ", #" + p.pr : ""),
                    "simulated cost " + p.cycles.toLocaleString() + ", instructions " + p.instructions.toLocaleString(),
                    "Click for the commit" + (p.pr ? ", shift-click for #" + p.pr : "")
                  ];
                }
              }
            }
          }
        },
        plugins: [eraBands]
      }));
    }
  }
}

function cell(content, className) {
  const td = document.createElement("td");
  td.append(content);
  if (className) td.className = className;
  return td;
}

function link(text, href) {
  return Object.assign(document.createElement("a"), { textContent: text, href, target: "_blank", rel: "noopener" });
}

function note(text, className) {
  const td = cell(text, "note " + (className ?? ""));
  td.colSpan = 4;
  return td;
}

const UNCOMPARED = { first: "The first point, so nothing to compare with", image: "A new simulation image, so not compared with the commit before" };

function renderTable() {
  const rows = [...changes.map((commit) => ({ commit })), ...failures.map((failure) => ({ failure }))]
    .toSorted((x, y) => (y.commit ?? y.failure).position - (x.commit ?? x.failure).position);
  document.getElementById("commit-rows").replaceChildren(...rows.map(({ commit, failure }) => {
    const row = commit ?? failure;
    const tr = document.createElement("tr");
    tr.append(
      cell(link(short(row.sha), repository + "/commit/" + row.sha), "mono"),
      cell(row.pr ? link(row.subject, repository + "/pull/" + row.pr) : row.subject),
      cell(commit ? commit.release : "—")
    );
    if (failure) {
      const details = document.createElement("details");
      details.append(Object.assign(document.createElement("summary"), { textContent: "Simulation failed, so no point" }), Object.assign(document.createElement("pre"), { textContent: failure.error }));
      tr.append(note(details, "costlier"));
      return tr;
    }
    if (commit.uncompared) {
      tr.append(note(UNCOMPARED[commit.uncompared]));
      return tr;
    }
    const summary = summaryOf(commit);
    if (!summary) {
      tr.append(note("No scenario shown was measured at both this commit and " + short(commit.since)));
      return tr;
    }
    tr.append(
      ...[summary.median, summary.lowest, summary.highest].map((change) => cell(percent.format(change), "num " + toneOf(change))),
      cell(percent.format(summary.largest.change) === percent.format(0) ? "—" : percent.format(summary.largest.change) + ", " + scenarioLabel(summary.largest), toneOf(summary.largest.change))
    );
    return tr;
  }));
}

function render() {
  themeCharts();
  renderChanges();
  renderSubjects();
  renderTable();
}

matchMedia("(prefers-color-scheme: dark)").addEventListener("change", render);
render();
`;

const escapeScript = (json: string) => json.replaceAll("<", "\\u003c");

const STYLE = `
:root {
  color-scheme: light dark;
  --sans: system-ui, -apple-system, "Segoe UI", sans-serif;
  --serif: ui-serif, Georgia, "Times New Roman", serif;
  --bg: #f5f4ef;
  --panel: #ffffff;
  --fg: #1f1e1d;
  --muted: #6b6a66;
  --line: #e3e1da;
  --grid: #ecebe6;
  --band: rgba(31, 30, 29, 0.045);
  --bad: #c4372b;
  --ok: #2f7d4a;
  --neutral: #9a9893;
  --link: #2f5fa7;
  --series-1: #3b7dd8;
  --series-2: #d9822b;
  --series-3: #8b5cc7;
  --series-4: #2a9d8f;
  --series-5: #c2557a;
  --series-6: #7a8a2e;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #1a1a19;
    --panel: #242423;
    --fg: #eceae4;
    --muted: #a3a19b;
    --line: #3a3936;
    --grid: #302f2d;
    --band: rgba(236, 234, 228, 0.05);
    --bad: #f0705f;
    --ok: #5cbf7f;
    --neutral: #7d7b76;
    --link: #8ab4f0;
    --series-1: #6aa3f0;
    --series-2: #eda155;
    --series-3: #b08be6;
    --series-4: #4fc3b4;
    --series-5: #e57fa2;
    --series-6: #b3c254;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font-family: var(--sans); line-height: 1.5; }
main { max-width: 1280px; margin: 0 auto; padding: 32px 16px 64px; display: flex; flex-direction: column; gap: 40px; }
a { color: var(--link); }
h1 { font-family: var(--serif); font-weight: 400; font-size: 2.25rem; margin: 0; text-wrap: balance; }
h2 { font-size: 1.25rem; font-weight: 600; margin: 0; }
h3 { font-size: 1rem; font-weight: 600; margin: 24px 0 8px; }
h4 { font-size: 0.875rem; font-weight: 500; margin: 0 0 8px; }
header, section { display: flex; flex-direction: column; gap: 12px; }
.lede { margin: 0; max-width: 72ch; font-size: 1.0625rem; }
.explain { margin: 0; max-width: 72ch; color: var(--muted); font-size: 0.875rem; }
.controls { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; font-size: 0.875rem; }
.controls strong { font-weight: 500; color: var(--muted); }
.controls select { font: inherit; padding: 2px 6px; background: var(--panel); color: var(--fg); border: 1px solid var(--line); border-radius: 6px; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 16px; min-width: 0; }
.chart-box { position: relative; height: 260px; }
.chart-box.tall { height: 340px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 520px), 1fr)); gap: 16px; }
.table-wrap { overflow-x: auto; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; }
table { border-collapse: collapse; width: 100%; font-size: 0.8125rem; font-variant-numeric: tabular-nums; }
th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 500; white-space: nowrap; }
tbody tr:last-child td { border-bottom: 0; }
.num { text-align: right; white-space: nowrap; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.note { color: var(--muted); }
.costlier { color: var(--bad); }
.cheaper { color: var(--ok); }
.flat { color: var(--muted); }
td pre { margin: 6px 0 0; white-space: pre-wrap; font-size: 0.75rem; color: var(--fg); }
td summary { cursor: pointer; }
.notes { font-size: 0.875rem; color: var(--muted); max-width: 72ch; }
.notes summary { cursor: pointer; color: var(--fg); }
.notes p { margin: 8px 0 0; }
`;

/** The history page: the data inline, and charts drawn in the browser. */
export function pageOf(
  points: Point[],
  { failures, releases, repository }: { failures: Failure[]; releases: ReleaseTag[]; repository: string }
): string {
  const inOrder = ordered(points);
  const data = {
    charts: chartsOf(inOrder, releases),
    changes: changesOf(inOrder, releases),
    failures,
    markers: markersOf(inOrder),
    commits: inOrder.map(({ commit: { sha, era, pr } }) => ({ sha, era, ...(pr && { pr }) })),
    latestScenarios: [...new Set(inOrder.at(-1)?.results.map(({ scenario }) => scenario))],
    releases: releasePoints(inOrder, releases),
    repository
  };
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>replace-content-transformer: performance history</title>
  <style>${STYLE}</style>
</head>
<body>
<main>
  <header>
    <h1>Performance history</h1>
    <p class="lede">The simulated cost of the public API on Node, at each of the ${inOrder.length} commits on <code>main</code> that changed the published package.</p>
    <div class="controls"><strong>Scenarios</strong> <span id="scenarios"></span></div>
  </header>

  <section id="changes">
    <h2>How much each commit changed the cost</h2>
    <p class="explain">Each column is one commit, compared with the commit measured before it, over the scenarios shown that have a result at both. The dot is the median scenario's change, and the line spans the lowest to the highest. Red is costlier, green cheaper. Shaded bands mark the API eras, and a dashed line a new simulation image, which isn't compared across.</p>
    <div class="card"><div class="chart-box tall"><canvas id="changes-chart" role="img" aria-label="The median, lowest and highest change in simulated cost at each commit, from the commit before it"></canvas></div></div>
  </section>

  <section id="subjects">
    <h2>Cost of each subject over time</h2>
    <p class="explain">A line per scenario, as a multiple of its cost at the chosen commit. A cross marks a commit with no point, such as where its output was wrong; its tooltip says why.</p>
    <div class="controls"><strong>Relative to</strong> <select id="reference"></select></div>
    <div id="charts"></div>
  </section>

  <section id="commits">
    <h2>Every commit measured</h2>
    <p class="explain">Newest first. Changes are from the last commit before it with a point, skipping any whose simulation failed, over the scenarios shown that have a result at both.</p>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Commit</th><th>Subject</th><th>Release</th><th class="num">Median</th><th class="num">Lowest</th><th class="num">Highest</th><th>Largest move</th></tr></thead>
        <tbody id="commit-rows"></tbody>
      </table>
    </div>
  </section>

  <details class="notes">
    <summary>How this was measured</summary>
    <p>Each scenario ran alone on Node, simulated under valgrind with optimisation off, which repeats whatever machine runs it, to within a few hundred instructions where a GC lands in the measured run. The cost is in CodSpeed's own scaled units, so the page compares costs only with each other.</p>
    <p>Each commit ran its own source with the dependencies its lockfile resolved. The drivers route each API era's exports onto the same subjects, so a line continues across an era change, though the change of driver there can move it too. A scenario whose output was wrong at a commit has no point there, and isn't compared.</p>
    <p>Click a point or a column for its commit, or shift-click for its PR.</p>
  </details>
</main>
  <script type="application/json" id="data">${escapeScript(JSON.stringify(data))}</script>
  <script type="module">${CLIENT}</script>
</body>
</html>
`;
}
