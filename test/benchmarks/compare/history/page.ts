import { sameImage, type Point } from "./point.ts";

export interface Marker {
  sha: string;
  kind: "era" | "image";
  text: string;
}

export interface SeriesPoint {
  sha: string;
  position: number;
  version: string;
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

export interface Release {
  tag: string;
  /** The last point at or before the release, in first-parent order. */
  sha: string;
  position: number;
}

const IMAGE_HASH_LENGTH = 7;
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

/** A chart per subject, a series per scenario, and where the subject has no point, and why. */
export function chartsOf(points: Point[]): Chart[] {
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
            version: commit.version,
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

/** Each release, newest first, at the last point at or before it. */
export function releasePoints(points: Point[], releases: { tag: string; position: number }[]): Release[] {
  return releases.flatMap(({ tag, position }) => {
    const point = points.findLast(({ commit }) => commit.position <= position);
    return point ? [{ tag, sha: point.commit.sha, position: point.commit.position }] : [];
  });
}

const CLIENT = String.raw`
import { Chart, registerables } from "https://esm.sh/chart.js@4.4.0";
Chart.register(...registerables);
const { charts, markers, commits, releases, repository } = JSON.parse(document.getElementById("data").textContent);
const order = new Map(commits.map((sha, index) => [sha, index]));
const scenarios = [...new Set(charts.flatMap((chart) => chart.series.map((series) => series.scenario)))];
const colours = ["#1f77b4", "#ff7f0e", "#2ca02c", "#d62728", "#9467bd", "#8c564b"];
const colourOf = (scenario) => colours[scenarios.indexOf(scenario) % colours.length];
const shown = new Set(scenarios);
let referencePosition = releases[0]?.position ?? 0;

const select = document.getElementById("reference");
for (const release of releases) select.append(new Option(release.tag + " (" + release.sha.slice(0, 7) + ")", String(release.position)));
select.append(new Option("the first point of each series", "0"));
select.addEventListener("change", () => {
  referencePosition = Number(select.value);
  render();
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

function referenceOf(points) {
  return points.findLast((p) => p.position <= referencePosition) ?? points[0];
}

const markerPlugin = {
  id: "markers",
  afterDatasetsDraw(chart) {
    const { ctx, chartArea, scales } = chart;
    for (const marker of markers) {
      const x = scales.x.getPixelForValue(order.get(marker.sha));
      if (x < chartArea.left || x > chartArea.right) continue;
      ctx.save();
      ctx.strokeStyle = marker.kind === "era" ? "#d62728" : "#999";
      ctx.setLineDash(marker.kind === "era" ? [] : [4, 4]);
      ctx.beginPath();
      ctx.moveTo(x, chartArea.top);
      ctx.lineTo(x, chartArea.bottom);
      ctx.stroke();
      ctx.fillStyle = ctx.strokeStyle;
      ctx.fillText(marker.text, x + 3, chartArea.top + 10);
      ctx.restore();
    }
  }
};

const instances = [];
function render() {
  for (const instance of instances.splice(0)) instance.destroy();
  const root = document.getElementById("charts");
  root.replaceChildren();
  for (const [adapter, forAdapter] of Map.groupBy(charts, (chart) => chart.adapter)) {
    root.append(Object.assign(document.createElement("h2"), { textContent: adapter }));
    for (const chart of forAdapter) {
      const card = Object.assign(document.createElement("div"), { className: "chart-container" });
      card.append(Object.assign(document.createElement("h3"), { textContent: chart.title }));
      const canvas = document.createElement("canvas");
      card.append(canvas);
      root.append(card);
      const series = chart.series.filter((s) => shown.has(s.scenario));
      const gaps = chart.gaps.filter((gap) => !gap.scenario || shown.has(gap.scenario));
      instances.push(new Chart(canvas, {
        type: "line",
        data: {
          datasets: [
            ...series.map((s) => {
              const reference = referenceOf(s.points);
              return {
                label: s.scenario,
                data: s.points.map((p) => ({ x: order.get(p.sha), y: p.cycles / reference.cycles, point: p, reference })),
                borderColor: colourOf(s.scenario),
                backgroundColor: colourOf(s.scenario)
              };
            }),
            ...(gaps.length > 0 ? [{
              label: "no point",
              type: "scatter",
              data: gaps.map((gap) => ({ x: order.get(gap.sha), y: 1, gap })),
              pointStyle: "crossRot",
              pointRadius: 7,
              borderColor: "#d62728"
            }] : [])
          ]
        },
        options: {
          parsing: false,
          scales: {
            x: { type: "linear", ticks: { callback: (value) => commits[value]?.slice(0, 7) ?? "" } },
            y: { title: { display: true, text: "simulated cost, relative" } }
          },
          onClick: (event, elements, instance) => {
            const element = elements[0];
            if (!element) return;
            const raw = instance.data.datasets[element.datasetIndex].data[element.index];
            const p = raw.point ?? raw.gap;
            const toPr = event.native.shiftKey && p.pr;
            window.open(toPr ? repository + "/pull/" + p.pr : repository + "/commit/" + p.sha, "_blank");
          },
          plugins: {
            tooltip: {
              callbacks: {
                label: (item) => {
                  if (item.raw.gap) return ["No point at " + item.raw.gap.sha.slice(0, 7) + (item.raw.gap.scenario ? ", " + item.raw.gap.scenario : ""), item.raw.gap.reason];
                  const p = item.raw.point;
                  return [
                    item.dataset.label + ": " + item.raw.y.toFixed(4) + "x " + item.raw.reference.sha.slice(0, 7) + "'s cost",
                    p.sha.slice(0, 7) + " v" + p.version + ", " + p.era + " API" + (p.pr ? ", #" + p.pr : ""),
                    "simulated cost " + p.cycles.toLocaleString() + ", instructions " + p.instructions.toLocaleString(),
                    "Click for the commit" + (p.pr ? ", shift-click for #" + p.pr : "")
                  ];
                }
              }
            }
          }
        },
        plugins: [markerPlugin]
      }));
    }
  }
}

render();
`;

const escapeScript = (json: string) => json.replaceAll("<", "\\u003c");

/** The history page: the data inline, and charts drawn in the browser, styled like the algorithm suite's report. */
export function pageOf(points: Point[], { releases, repository }: { releases: { tag: string; position: number }[]; repository: string }): string {
  const inOrder = ordered(points);
  const data = {
    charts: chartsOf(inOrder),
    markers: markersOf(inOrder),
    commits: inOrder.map(({ commit }) => commit.sha),
    releases: releasePoints(inOrder, releases),
    repository
  };
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>replace-content-transformer: performance history</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 1400px; margin: 0 auto; padding: 20px; background: #f5f5f5; }
    .header, .controls, .chart-container { background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
    h1 { margin: 0 0 10px 0; color: #333; }
    .meta { color: #666; font-size: 14px; }
    .controls label { margin-right: 14px; display: inline-block; }
    .chart-container h3 { margin-top: 0; color: #333; font-size: 16px; }
  </style>
</head>
<body>
  <div class="header">
    <h1>Performance history</h1>
    <div class="meta">Each point is a commit's cost on Node, simulated under valgrind with optimisation off, which repeats exactly whatever machine runs it. The cost is in CodSpeed's own scaled units, so each series is shown relative to the chosen commit. Red lines mark where the API era changes, an expected break; dashed lines mark a change of simulation image. A cross marks a commit with no point there, such as where its output was wrong; its tooltip says why. Click a point for its commit, or shift-click for its PR. ${inOrder.length} commits.</div>
  </div>
  <div class="controls"><strong>Relative to</strong> <select id="reference"></select></div>
  <div class="controls"><strong>Scenarios</strong> <span id="scenarios"></span></div>
  <div id="charts"></div>
  <script type="application/json" id="data">${escapeScript(JSON.stringify(data))}</script>
  <script type="module">${CLIENT}</script>
</body>
</html>
`;
}
