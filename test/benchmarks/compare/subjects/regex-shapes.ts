/** The regex-shapes suite: the regex strategy alone, over content shapes grouped by what each forces at a chunk boundary. */
import { RegexSearchStrategy } from "../../../../src/search-strategies/regex/search-strategy.ts";
import { drive } from "../../regex-shapes/drive.ts";
import { chunksOf, shapes, type ContentShape } from "../../regex-shapes/shapes.ts";
import type { Scenario, Subject } from "./types.ts";

const STRATEGY = "src/search-strategies/regex/search-strategy.ts";
const SHORT_STREAM_LENGTH = 1024;

function scenarioOf(shape: ContentShape): Scenario {
  const strategy = new RegexSearchStrategy(shape.pattern);
  const chunks = chunksOf(shape.content, shape.chunkSize);
  return {
    name: shape.name,
    shortStream: shape.content.length < SHORT_STREAM_LENGTH,
    run: () => drive(strategy, chunks),
    async check() {
      const { output, outputChunks, peakBuffer } = drive(strategy, chunks);
      if (output !== shape.content) throw new Error(`${shape.name}: the output isn't the input`);
      return { outputChunks, peakHeld: peakBuffer };
    }
  };
}

export function regexShapesSubjects(): Subject[] {
  return [...Map.groupBy(shapes, ({ boundary }) => boundary)].map(([boundary, inGroup]) => ({
    id: `regex-shapes/${boundary}`,
    suite: "regex-shapes",
    labels: [boundary],
    uses: [{ module: STRATEGY, export: "RegexSearchStrategy" }],
    scenarios: inGroup.map(scenarioOf)
  }));
}
