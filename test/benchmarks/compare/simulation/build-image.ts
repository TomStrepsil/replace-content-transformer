/**
 * `node test/benchmarks/compare/simulation/build-image.ts`, from the repo
 * root: builds the simulation image as `bench:compare` would, for CI to cache.
 */
import { buildImage } from "./simulator.ts";

buildImage(process.cwd());
