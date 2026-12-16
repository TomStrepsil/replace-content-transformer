import { withinTimeLimit } from "./time-limit.ts";

const work: Record<string, () => Promise<void>> = {
  pending: () => new Promise(() => {}),
  settled: () => Promise.resolve()
};
const [kind, limitMs] = process.argv.slice(-2);

try {
  await withinTimeLimit(work[kind](), Number(limitMs));
  console.log("settled");
} catch (error) {
  console.log((error as Error).message);
}
