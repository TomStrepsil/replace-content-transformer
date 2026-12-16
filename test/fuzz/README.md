# Fuzzing

Property-based tests with [fast-check](https://fast-check.dev/), through `@fast-check/vitest`, check that the same matches come out however a stream is split, over generated input rather than the curated tables in [`splits.ts`](../splits.ts).

```bash
# Part of the ordinary suite: 1,000 cases per property from a fixed seed, and every finding replayed
npm test

# Vitest's fuzz mode: 100,000 cases per property from a random seed, recording what fails as findings
npm run test:fuzz
FUZZ_RUNS=500000 npm run test:fuzz
```

`FUZZ_RUNS` and `FUZZ_SEED` (an integer, or `random`) override the budget in either mode. A value that isn't one fails the run rather than being passed to fast-check.

## Properties

Each property generates a stream as a list of chunks, so the haystack is their concatenation, and compares the streamed result with a non-streaming reference:

| Property file                                                                                                      | Generates                                                                                                                                                                                                                  | Reference                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`string-anchor/`](../../src/search-strategies/string-anchor/search-strategy.property.test.ts)                     | 1 to 3 anchors                                                                                                                                                                                                             | a lazy `RegExp` of the escaped anchors, for the matches and their stream indices                                                                         |
| [`regex/`](../../src/search-strategies/regex/search-strategy.property.test.ts)                                     | patterns for `RegexSearchStrategy` and `LeanRegexSearchStrategy`                                                                                                                                                           | `RegExp.prototype.exec`, skipping zero-length matches, for the matches, captures, groups, `index`, `indices` and stream indices                          |
| [`balanced-pair/`](../../src/search-strategies/balanced-pair/search-strategy.property.test.ts)                     | opening and closing anchors                                                                                                                                                                                                | a nesting scan one position at a time, for anchors that cannot overlap; the unsplit input for any anchors; both for the matches and their stream indices |
| [`adapters/web/`](../../src/adapters/web/transformer.property.test.ts)                                             | anchors or patterns, a lookahead `highWaterMark`, and for `ReplaceContentTextTransformer` chunks including empty ones, for `ReplaceContentTransformer` UTF-8 bytes split anywhere, inside a character or a byte order mark | the same references, through each engine, a leading byte order mark kept but not searched                                                                |
| [`adapters/node/`](../../src/adapters/node/transform.property.test.ts)                                             | as for `ReplaceContentTransformer`, for `ReplaceContentTransform`                                                                                                                                                          | as for `ReplaceContentTransformer`                                                                                                                       |
| [`lookahead-transform-engine/`](../../src/engines/lookahead-transform-engine/engine.property.test.ts)              | trees of `nested()` replacements up to three levels deep, how long each takes and whether it waits for an earlier one to be called, a concurrency and a `highWaterMark`; then an interruption and when it lands: `cancel()`, either signal, or a failing sink, replacement or source                                                                                                         | the tree written out in stream order, with never more replacements active than the concurrency, and an end to every stream; interrupted, an end to the stream, every slot released once and every replacement closed                               |

Each strategy is also checked paused at every match (equal to an uninterrupted run) and stopped at any match (output equal to input).

The regex patterns use literals, classes, groups, backreferences, alternation, greedy, lazy and nullable quantifiers, positive lookaheads, and the `s`, `u`, `i` and `d` flags. Boundary assertions, the `m` flag, lookbehinds and negative lookaheads are left out, as the strategy [doesn't support them](../../src/search-strategies/regex/README.md#limitations). The only backreference, `([ab])\1`, repeats one character, so no chunk can end further into a repeat than the 64 characters a backreference [can see](../../src/search-strategies/regex/README.md#️-backreferences). A backreference to a longer group would reach that gap, and would need to be declared as one (see [Findings](#findings)).

## Layout

The properties live beside the code they test, as `*.property.test.ts`, as unit tests do. What they share is here:

| File                                   | Holds                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`fuzz.ts`](./fuzz.ts)                 | `fuzz(property, title, arbitraries, check, gaps)`, which registers a property under a stable name, the name leading its title, and replays its findings. `check` throws or rejects when it fails, so a finding can run it again. `gaps` names the inputs of each gap the design accepts, which the property skips. Also the budget |
| [`arbitraries.ts`](./arbitraries.ts)   | The generators: `chunksOver(units)` and `textOver(units)`, built from whole units so a split never cuts a surrogate pair, `anchorsOver(units)` and `regexPattern()`                                                                                                                                                                |
| [`references.ts`](./references.ts)     | The non-streaming references: `lazyAnchorPattern(anchors)`, `nativeSegments(pattern, haystack)` and `nativeMatchDetails(pattern, haystack)`, and `streamIndicesIn(segments)`, the stream indices of a reference's matches                                                                                                          |
| [`replacements.ts`](./replacements.ts) | What the adapter properties share: each search strategy and engine, bracketing every match, the bracketed reference for text and for bytes, and `byteChunksOf(haystack, cuts)`                                                                                                                                                     |
| [`findings.ts`](./findings.ts)         | Recording and reading findings                                                                                                                                                                                                                                                                                                     |
| `findings/`                            | The findings, created with the first                                                                                                                                                                                                                                                                                               |

## Replaying a failure

A failure reports the shrunk counterexample, and the seed and path that replay it. Each property draws its own seed, so replay only the property that failed, by the name that leads its title. `FUZZ_PROPERTY` skips every other property and the replays of its findings, and `FUZZ_PATH` needs it:

```bash
FUZZ_PROPERTY=RegexSearchStrategy/matches-native FUZZ_SEED=-1631965467 FUZZ_PATH="39:6:4" npm run test:fuzz
```

## Findings

`npm run test:fuzz` writes each shrunk counterexample to `findings/` as JSON: the property's name, the counterexample, the first line of the error, the value the failed assertion received as `actual`, and the seed and path. While a property has an `open` finding, no other is recorded for it, since each random seed shrinks the same failure to a different counterexample. `npm test` replays every finding there, so it is checked on every run, whatever the seed, without running the fuzz. A finding is kept only while it still fails, and has one of two statuses:

- `open`: a failure with no fix yet. The replay runs it as an expected failure.
- `inherent`: a gap the design accepts. Name the inputs of the gap in the property's `gaps`, as a predicate, so the property skips them and the fuzz stays green, and name it in the finding's `gap`. The replay checks that the counterexample still falls in the gap, and pins the recorded error and `actual`, so a different wrong answer is noticed. The finding must also carry a `why`, a sentence or two saying what makes the gap inherent and where it is documented. The replay fails without one, because a finding nobody can explain is one nobody can retire.

**When a fix lands, promote the finding and delete it.** An `open` finding whose fix has landed shows up as an unexpected pass. Add the case as a named test beside the code that fixed it, such as a row in the strategy's `it.each` split table, then delete the JSON file. There is no "fixed" status: a fixed case is a regression test, and belongs in the ordinary suite, under a name that says what it protects. The fuzz won't record it again, because it no longer fails.
