# Regex Search Strategy

A strategy that matches patterns using **regular expressions** with intelligent partial match detection to handle patterns spanning chunk boundaries.

## Algorithm Overview

This strategy uses JavaScript's [`RegExp.prototype.exec`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/RegExp/exec) for pattern matching, combined with a partial matching transformation to detect when a chunk might end mid-pattern. Unlike simple string matching, regex patterns can be unbounded (e.g., wildcards), requiring sophisticated logic to determine when to buffer content.

Unlike C/C++ (via [PCRE/PCRE2](https://www.pcre.org/original/doc/html/pcrepartial.html), [RE2](https://github.com/google/re2?tab=readme-ov-file#matching-interface), [Boost.Regex](https://www.boost.org/doc/libs/1_34_1/libs/regex/doc/partial_matches.html)), Python ([via third party regex module](https://pypi.org/project/regex/#:~:text=Added%20partial%20matches)) or Java (via [`hitEnd`](https://docs.oracle.com/javase/8/docs/api/java/util/regex/Matcher.html#hitEnd--)), Javascript has no canonical/innate partial-matching for regular expressions.

This library uses a sibling package ([`regex-partial-match`](https://github.com/TomStrepsil/regex-partial-match/)) to generate a "partial match" regex on construction, based on the supplied pattern, allowing detection of potential incomplete matches at chunk boundaries, thus allowing buffering only where a continued match is possible.

This has been chosen for simplicity and performance, with libraries such as [`incr-regex-package`](https://www.npmjs.com/package/incr-regex-package), [`dfa`](https://github.com/foliojs/dfa), [`refa`](https://github.com/RunDevelopment/refa), which might provide partial-match capability (and perhaps resolve some of the lookaround [limitations](#limitations)), not evaluated [^1].

To enable optimistic/early reporting, certain regular expression features are unsupported, e.g. [lookbehinds](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Lookbehind_assertion) and negative [lookaheads](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Lookahead_assertion). [Backreferences](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Backreference) are supported, but carry streaming-specific caveats. See [Limitations](#limitations) for full explanation.

> [!WARNING]
> The strategy reports each match to `sink.reportMatch()` as a `StreamRegexMatch` (rather than a `string`). This array-like value provides capture groups via `match[1]`, `match[2]`, etc., and named groups via `match.groups`. Its `index` is an offset into the whole stream. The native `input` property identifies the string passed to one `exec()` call; a streaming scan uses changing buffers, so that property cannot identify the complete stream, and the strategy sets it to `undefined`. `StreamRegexMatch` is exported from the package root.

> [!NOTE]
> Where the `d` flag is provided, indices are mapped to be offsets into the stream as a whole. The indices on the match will duplicate the `streamIndices` passed to the replacement function. However, the `groups` property on indices is also updated, which may prove more useful.

## Lean Bundles

`RegexSearchStrategy` builds its `PartialMatchRegExp` from `regex-partial-match`'s default entry, so a bundle that includes it carries the full class, including rules this strategy never uses. `LeanRegexSearchStrategy` behaves identically and takes the same options, but takes only a `PartialMatchRegExp` you build, from whichever entry suits the pattern. It differs only in what it leaves out of a bundle: `RegexSearchStrategy` given a `PartialMatchRegExp` uses it as it is too, so either can be configured with module options such as a [larger `longestPartial`](#️-backreferences).

```ts
import PartialMatchRegExp, { withModules } from "regex-partial-match/core";
import backreferences from "regex-partial-match/modules/backreferences";
import { LeanRegexSearchStrategy } from "replace-content-transformer";

new LeanRegexSearchStrategy(new PartialMatchRegExp(/\{\{(\w+)\}\}/));

const WithBackreferences = withModules(backreferences);
new LeanRegexSearchStrategy(new WithBackreferences(/(["'])(.*?)\1/));
```

Build from `core`, binding `withModules(backreferences)` only if the pattern has a backreference; no other module is needed.[^13]

Anything other than a `PartialMatchRegExp` instance, from any entry point, throws a `TypeError`.

> [!NOTE]
> The smaller bundle needs a bundler that tree-shakes. Without one, importing from the package root also loads `RegexSearchStrategy`, and with it the full `PartialMatchRegExp` class and every module, so `LeanRegexSearchStrategy` saves nothing there. [`searchStrategyFactory`](../../../docs/search-strategies.md#choosing-a-strategy) continues to return `RegexSearchStrategy`.

## How It Works

### Dual Regex Approach

The strategy maintains two regex patterns:

```typescript
import PartialMatchRegExp from "regex-partial-match";
import { isPartialMatchRegExp } from "regex-partial-match/features";

class LeanRegexSearchStrategy {
  private readonly completeMatchRegex: RegExp; // Original pattern
  private readonly partialMatchRegex: PartialMatchRegExp; // Updated for partial detection

  constructor(partialMatchRegex: PartialMatchRegExp) {
    this.partialMatchRegex = partialMatchRegex;
    this.completeMatchRegex = new RegExp(
      partialMatchRegex.source,
      partialMatchRegex.flags
    );
  }
}

class RegexSearchStrategy extends LeanRegexSearchStrategy {
  constructor(needle: RegExp) {
    super(
      isPartialMatchRegExp(needle) ? needle : new PartialMatchRegExp(needle)
    );
  }
}
```

A `PartialMatchRegExp` reports the original pattern's `source` and `flags`, so the original is rebuilt from it. See [Lean Bundles](#lean-bundles) for why the logic lives in `LeanRegexSearchStrategy`.

### Scanning with the Partial Regex

Each scan position gets one `exec` of the **partial** regex, and where that match ends decides what happens:

```
p = partialMatchRegex.exec(remainingHaystack)

  p reaches the end  → more input could change it: emit the text before p.index, buffer the rest
  p ends short of it → settled: p is the match, emit it
```

A match that ends short of the end cannot have used the `$(?![\s\S])` truncation marker, which only matches at the end, so it is exactly the original pattern's match at that index: the same text, capture groups and `d`-flag indices. And since the partial regex matches everything the original does, and never starts later, the scan cannot miss a match.

Deferring is always safe, because whatever is still buffered when the stream ends is settled with the original pattern (see [End of Stream](#end-of-stream)). The scan does not check whether a deferred match is already complete [^2], so `/END/` over `"xxEND"` is held until the next chunk. When nothing is viable, the partial regex still matches, with zero length at the end, so the same rule emits everything [^3].

**Lookaheads** break the "ends short means settled" argument: the match can end short of the end while part of the pattern still read the end, inside the assertion. For these patterns a short match is also passed to `hitEnd()`, modelled on the JDK's [`Matcher.hitEnd()`](https://docs.oracle.com/javase/8/docs/api/java/util/regex/Matcher.html#hitEnd--), and deferred if it returns `true`. Other patterns, backreferences included [^4], skip the check entirely. One case `hitEnd()` cannot see is covered next, in [Lookahead Confirmation](#lookahead-confirmation).

### Lookahead Confirmation

A short match is identical for the text it _consumes_, not for what it _asserts_. A positive lookahead is zero-width: its atoms are partialised like everything else, so `(?=bc)` is satisfied by a bare `b` at the end. The match ends short of the end, so on a lookahead pattern it is not settled on that alone. `hitEnd()` sees the truncation, because the partial regex read the end inside the assertion:

```
Pattern: /a(?=bc)/
Chunk:   "ab"

partialMatchRegex.exec() → "a" at position 0, ending at 1 of 2
hitEnd()                 → true: the assertion ran into the edge, so "a" is deferred
```

A capture inside the assertion is held the same way: `/a(?=(b+))/` over `"ab"` waits until the capture can no longer grow [^5].

The one thing it cannot see is a lookahead read in an _earlier iteration_ of a quantified group. ECMAScript resets a quantified group's captures on every iteration, including the partial regex's truncation markers, so the evidence is wiped before the match ends:

```
Pattern: /(?:a(?=bcd)|b)+/
Chunk:   "abc"

partialMatchRegex.exec() → "ab" at position 0
hitEnd()                 → false: the (?=bcd) read in iteration 1 is invisible
```

`"abcx"` matches only `"b"` at index 1, so `"ab"` must not be emitted. Where the pattern uses a lookahead, a candidate that `hitEnd()` has settled is therefore confirmed: the original pattern, anchored at the candidate's index, has to produce **the same match**, extent _and_ captures. Otherwise the candidate is buffered from its own index, like a deferred one. The emitted match is the confirmation's own, so `groups` and `d`-flag indices are what a non-streaming `exec` returns. It is a documented limit of `hitEnd()` upstream: see [What it cannot see](https://github.com/TomStrepsil/regex-partial-match/blob/main/docs/api.md#what-it-cannot-see).

```
Pattern: /(?:a(?=bcd)|b)+/

  ["abcd"]       → confirmed on the spot → match "ab", then "cd"
  ["abc", "d"]   → "abc" held; "abcd" confirms → match "ab", then "cd"
  ["abc", "x"]   → "abc" held; "abcx" has no match at 0 → "a" as non-match text, then "b" as the match
```

Both the probe and the confirmation are decided once, at construction, from the partial regex's `features`, so a pattern without a lookahead pays for neither. See [Positive lookaheads](#️-positive-lookaheads) for the cost.

### Settled Match

A partial match that ends short of the end is final, and is emitted as the match:

```
Pattern: /PLACEHOLDER/
Chunk:   "Hello PLACEHOLDER world"

partialMatchRegex.exec() → "PLACEHOLDER" at position 6, ending at 17 of 23

┌─────────────────────────────────────┐
│ Chunk: "Hello PLACEHOLDER world"    │
│               ^^^^^^^^^^^           │
│               ends before the edge  │
└─────────────────────────────────────┘

Result:
  - "Hello " → non-match
  - "PLACEHOLDER" → match
  - " world" → non-match
```

### Deferred Match

A partial match that reaches the end might still change, so it is buffered rather than emitted:

```
Pattern: /PLACEHOLDER/
Chunk:   "Hello PLACE"

partialMatchRegex.exec() → "PLACE" at position 6, ending at 11 of 11

┌──────────────────────────────────────────────┐
│ Chunk: "Hello PLACE"                         │
│               ^^^^^                          │
│               reaches the edge — defer       │
└──────────────────────────────────────────────┘

Output: "Hello " (non-match)
Buffer: "PLACE"
```

This is what makes the strategy chunk-invariant, except where a chunk ends more than 64 characters into the text a backreference repeats (see [Backreferences](#️-backreferences)). The same rule covers three hazards that look distinct but are the same question — _does the partial match run into the edge?_

```
Pattern: /foo.?bar|o/          "x fooXbar"
  ["x fo", "oXbar"]            → one match, "fooXbar" (not two `o` matches)

Pattern: /[A-Z]+/              "please MATCH this"
  ["please MAT", "CH this"]    → one match, "MATCH" (not "MAT" + "CH")

Pattern: /\d{4}-\d{2}|\d{4}/   "born 2024-06 ok"
  ["born 2024-", "06 ok"]      → one match, "2024-06" (not "2024")
```

The third defeats a naive guard: `2024` ends well short of the edge, but `2024-` was still a viable prefix of the higher-priority branch. The partial regex prefers that branch, so its candidate reaches the edge and is deferred.

### Buffer Continuation

When the next chunk arrives, combine it with the buffer and re-evaluate:

```
Previous buffer: "PLACE"
Next chunk:      "HOLDER and more"

Combined: "PLACEHOLDER and more"

Step 1: partialMatchRegex.exec() → "PLACEHOLDER" at position 0, ending short of the edge

┌──────────────────────────────────────────────┐
│ Combined: "PLACEHOLDER and more"             │
│            ^^^^^^^^^^^                       │
│            Complete match!                   │
└──────────────────────────────────────────────┘

Result:
  - "PLACEHOLDER" → match
  - " and more" → continue processing
  - buffer: "" (cleared)
```

### Failed Partial Match

If the buffer doesn't complete a match:

```
Previous buffer: "PLACE"
Next chunk:      "BO wrong"

Combined: "PLACEBO wrong"

partialMatchRegex.exec() → nothing viable for "PLACEHOLDER"

┌──────────────────────────────────────────────┐
│ Combined: "PLACEBO wrong"                    │
│                                              │
│ Not a complete or partial match              │
│ Flush buffer                                 │
└──────────────────────────────────────────────┘
```

### End of Stream

Once the stream ends, nothing further can arrive, so whatever is buffered is settled with the **original** pattern — no partial regex, no deferral:

```
Pattern: /abc|b/
Buffer at end of stream: "ab"

completeMatchRegex.exec("ab") → "b" at position 1

┌──────────────────────────────────────────────┐
│ Buffer: "ab"                                 │
│           ^   nothing more can extend it     │
│               so the match is final          │
└──────────────────────────────────────────────┘

Output: "a" (non-match), then "b" (match)
```

Every match found this way is emitted as a real match; whatever never becomes one is emitted as a single trailing non-match segment. This is what allows the scan to defer — content held back at a chunk boundary is still reported as a match if it is one.

> [!NOTE]
> This is the strategy's [`settle()`](../types.ts), which reports to the sink as `processChunk` does. Its [`flush()`](../types.ts) returns the buffer as it is, without searching it, which is what an engine uses once `stopReplacingSignal` has aborted.
>
> When the sink stops `processChunk` or `settle` at a match, e.g. once `stopReplacingSignal` aborts, whatever was not yet reported stays in the buffer, for `flush()` to return or for the search to carry on from, reporting the same `streamIndices`.

## Partial Match Transformation

See documentation of `regex-partial-match` for explanation of [how it works](https://github.com/TomStrepsil/regex-partial-match/tree/main?tab=readme-ov-file#how-it-works).

**Example transformation:**

```
Original pattern:    /PLACEHOLDER/
Complete regex:      /PLACEHOLDER/
Partial regex:       /(?:P|$(?![\s\S]))(?:L|$(?![\s\S]))(?:A|$(?![\s\S]))(?:C|$(?![\s\S]))(?:E|$(?![\s\S]))(?:H|$(?![\s\S]))(?:O|$(?![\s\S]))(?:L|$(?![\s\S]))(?:D|$(?![\s\S]))(?:E|$(?![\s\S]))(?:R|$(?![\s\S]))/

The partial regex matches progressively:
  "P" or "PL" or "PLA" or "PLAC" ... or "PLACEHOLDER"

This allows detection of incomplete patterns at chunk boundaries.
```

An atom under `*`, `+` or `{n,}` keeps the truncation branch only for its minimum count, and repeats as a native loop after it:

```
Original pattern:    /\S+/
Partial regex:       /(?:\S|$(?![\s\S]))\S*/
```

See [Quantified atoms](https://github.com/TomStrepsil/regex-partial-match/blob/main/docs/how-it-works.md#quantified-atoms).

## State Management

```typescript
type RegexSearchState = {
  /** Content received but not yet reported, and its position in the stream */
  held: Readonly<HeldText<StreamRegexMatch>>;
  /** Buffer length, in code units, at the last scan of the held-back content */
  evaluatedBufferLength: number;
};
```

These fields are internal to the strategy, and hidden from its published types. `held` is shared with the anchor strategies. It joins each chunk to what it holds, and reports text and matches to the engine's sink in order. Once a scan finishes, it keeps exactly what is unreported, with its stream offset, even if the scan or a sink call throws. It keeps a small tail of a large chunk as a copy, as a slice would keep the whole chunk in memory until the next one arrives. A scan stopped at a match keeps the rest of the chunk for the search to carry on with, in place until little of it is left, and then as a copy too. `evaluatedBufferLength` decides when a long candidate is next re-scanned (see [Unbounded Quantifiers](#️-unbounded-quantifiers)).

**State transitions:**

- **Initial:** `held` is empty, `evaluatedBufferLength = 0`
- **Complete match found:** Report the match, hold nothing before it
- **Partial match detected:** Hold the matched portion
- **No match (complete or partial):** Report content as non-match
- **Settle:** Settle what is held — report any matches it still holds, then any trailing content
- **Flush:** Return everything held, and clear it

## Limitations

Due to the streaming nature of the algorithm, or due to the implementation of [`regex-partial-match`](https://github.com/TomStrepsil/regex-partial-match), certain regex features are problematic:

### ❌ Lookbehinds

```js
/(?<=foo)bar/;
/(?<!foo)bar/;
```

Problem: A chunk beginning with "bar" would naively match.

Knowing to store "foo" in a buffer to negate the match would require a non-native regular expression state machine, or otherwise.

### ❌ Negative lookaheads

```js
/foo(?!bar)/;
```

Problem: A chunk ending "foo" would naively match.

Knowing when to buffer requires understanding if the part of the regular expression next to match is a lookahead. To implement would require a non-native regular expression state machine, or otherwise.

> [!NOTE]
> This restriction is specifically about **predictive** negative lookaheads: ones whose truth depends on content that hasn't arrived yet. `(?!bar)` needs to see, and rule out, up to three more characters before it can be trusted — that's exactly the case this strategy can't support without a full state machine.
>
> It does _not_ apply to [`regex-partial-match`](https://github.com/TomStrepsil/regex-partial-match/)'s own internal use of `(?![\s\S])`, visible in the generated partial regex — e.g. `(?:P|$(?![\s\S]))(?:L|$(?![\s\S]))...` for `/PLACEHOLDER/` (see [Partial Match Transformation](#partial-match-transformation)). That marker only ever asserts absence of _already-received_ content, never a claim about anything still to arrive [^6].
>
> - `(?!bar)` (user pattern): depends on 3 characters not yet received → must know to buffer to find out, despite complete expression matching → **unsupported**.
> - `(?![\s\S])` (internal marker): depends on zero unseen characters, it's an assertion of _absence_ → always decidable immediately → **safe**.

### ❌ Boundary assertions

```js
/^foo/;
/foo$/;
/\bfoo/;
/foo\B/;
```

Problem: `^`, `$`, `\b`, and `\B` all evaluate against whatever string `exec()` happens to be called with — but this strategy re-slices the haystack via `.substring()` on every scan, so that string's own start/end doesn't necessarily line up with the true start/end of the stream. An assertion can wrongly fire right after an earlier match, or at a chunk's trailing edge before it's known whether more content is coming — a confirmed, silently incorrect match, not just imprecision. Rejected by [input validation](./input-validation.ts) rather than silently producing wrong results.

### ❌ Multiline flag

```js
/^foo$/m;
```

Problem: `m` only changes the behaviour of `^` and `$`, both of which are unsupported above — so a pattern using `m` either has no anchors to affect (making the flag a pointless no-op) or has anchors that are already rejected on their own. Rejected by [input validation](./input-validation.ts) for a clearer error at the point of use, rather than silently accepted as a no-op.

### ❌ Global / sticky flags

```js
/foo/g;
/foo/y;
```

Problem: This strategy already finds every match itself by advancing its own cursor, but `exec()`'s `g`/`y` behaviour keeps its own `lastIndex` cursor on the regex object, which goes stale between the strategy's internal calls and can silently drop matches [^7]. Rejected by [input validation](./input-validation.ts) rather than silently stripped.

### ⚠️ Positive lookaheads

```js
/border(?=-top)/;
```

Supported, and chunk-invariant — but the assertion reads content the match itself does not consume, so a candidate cannot be emitted until that content has arrived. Fed `"border"`, the strategy holds it: `-top` may be in the next chunk, or may never come. See [Lookahead Confirmation](#lookahead-confirmation) for the mechanism.

A capture inside the assertion (`/a(?=(b+))/`) is held until it can no longer grow; capturing groups inside a lookahead are accepted.

Two costs follow:

- **Deferral past the end of the match.** A match whose own text ends well inside the chunk is still buffered, for as much content as the lookahead can inspect. That is bounded by the assertion's own length for a fixed one like `(?=-top)`, but a lookahead containing an unbounded quantifier (`/foo(?=.*;)/`) inherits [Unbounded Quantifiers](#️-unbounded-quantifiers) and can hold the buffer to the end of the stream.
- **A `hitEnd()` probe and a second `exec` per candidate.** Every candidate that ends short of the edge is probed, and the ones `hitEnd()` settles cost one anchored `exec` against the original pattern for confirmation. That measured about 1.24x on the lookahead content shape [^8]. Patterns with no lookahead are unaffected.

### ⚠️ Backreferences

```js
/(.+?) \1/;
```

Backreferences are supported, including across chunk boundaries: [`regex-partial-match`](https://github.com/TomStrepsil/regex-partial-match/) compiles each backreference into a form that can run out of input part way through its capture (see [its documentation](https://github.com/TomStrepsil/regex-partial-match/blob/main/docs/modules/backreferences.md)). `/(.+?) \1/` matches `"foo foo"` split as `"foo f"` + `"oo bar"`, `/(a)\1b|a/` over `"aa"` + `"b"` yields `"aab"`, not `"a"`, `"a"`, `"b"` [^4], and `/(ab)\1|(abc)\2/` over `"ab"` + `"ca"` + `"bc"` yields `"abcabc"`.

That comes with caveats for streaming use:

- **Not chunk-invariant where a chunk ends more than 64 characters into the text a backreference repeats.** `regex-partial-match` lets a backreference run out of input only within the first 64 characters of its capture (its `longestPartial`), which bounds the work a failing backreference does. The limit applies to each backreference (`\1`, `\k<name>`) on its own, counting how far a chunk ends into the text that backreference repeats. It doesn't limit the length of a match, or of the group it captures, which can each be split anywhere. Where a chunk ends further in than that, the candidate isn't held for the next chunk, so the match can differ from the unsplit one. `/(\w+)-\1/` over a 100-character word of `a`s, a `-` and the word again matches all 201 characters unsplit, and wherever a chunk ends up to 64 characters into the second word. Split 65 characters in, it yields 35 characters of text, a 131-character match and 35 more characters of text; 79 characters in, 21 characters of text, a 159-character match and 21 more. Under [`maxBufferLength`](#️-unbounded-quantifiers), the end of a search window counts as a chunk end does, and a window ends up to `maxBufferLength + 1` code units past where the search starts, so one chunk can be affected too. At a limit of 201, the same input after 36 characters of other text yields 71 characters of text and a 131-character match, unsplit. A match whose backreferences each repeat no more than 64 characters, such as a quote character or a tag name, is never affected, at any `maxBufferLength`: no chunk or window can end further into such a repeat than a backreference can see.
- **Performance.** Constructing the partial-match regex is slightly more expensive than a native `RegExp`. A backreference that fails reads up to `longestPartial` characters ahead before giving up, so on long input where backreferences often fail, `exec()` can cost several times the native pattern.

> [!TIP]
> To hold a backreference across chunks further into its capture, build a `PartialMatchRegExp` with a larger `longestPartial` and pass it to `RegexSearchStrategy`, which uses a `PartialMatchRegExp` it is given as it is. The work a failing backreference does grows with the limit: in the slowest of upstream's [`longestPartial` benchmarks](https://github.com/TomStrepsil/regex-partial-match/blob/main/docs/modules/backreferences.md#️-longestpartial), about 9x the native pattern at 64 and 24x at 256. Size it to the longest text a backreference must repeat across a chunk boundary:
>
> ```ts
> import { withModules } from "regex-partial-match/core";
> import { backreferencesWith } from "regex-partial-match/modules/backreferences";
> import { RegexSearchStrategy } from "replace-content-transformer";
>
> const WithLongerPartials = withModules(backreferencesWith({ longestPartial: 256 }));
> new RegexSearchStrategy(new WithLongerPartials(/(\w+)-\1/));
> ```
>
> The instance is recognised only if it comes from the same installed copy of `regex-partial-match` as this package's. It is a peer dependency, so your import resolves to that copy, and a range incompatible with `^2.2.1` fails at install rather than installing a second copy. One from another copy, as `--legacy-peer-deps` can allow, is rebuilt with the default modules, losing its `longestPartial`, where `LeanRegexSearchStrategy` throws a `TypeError`.

### ⚠️ Unbounded Quantifiers

```js
/foo.+bar/s;
/foo.+/;
/[A-Z]+/;
/\p{Uppercase_Letter}+/u;
```

Problem: an unbounded quantifier has no reason to stop at a chunk edge. While a match could still grow it is buffered, so the matches are the same however the stream is split, but the memory is not.

The cost is decided by whether the pattern can _settle_:

| Pattern                                 | Peak buffer, without a ceiling       |
| --------------------------------------- | ------------------------------------ |
| `/\{\{[^{}]*\}\}/` over templating text | one pending match (8 chars measured) |
| `/\{\{[^{}]*\}\}/` over prose           | one pending delimiter prefix         |
| `/foo.+/`                               | the rest of the stream               |
| `/\S+/` over unbroken text              | the whole stream                     |

A terminator the body cannot consume **bounds** the buffer without emptying it: a match in progress when a chunk ends is held, so the peak is the longest pending match (8 characters for the templating shape in the [content-shape benchmarks](../../../test/benchmarks/regex-shapes/README.md)) and does not grow with the stream.

`/\S+/` over text with no whitespace never reaches a point where more input could not extend the match, so without a ceiling it would hold the entire stream; nothing but the next chunk can say whether the run continues. A candidate this large is re-scanned from position 0, but only once the buffer has doubled since the last scan, so the cost is amortised linear in stream length.

Both the 1024-character threshold and the growth factor of 2 can be changed with the `minCandidateLengthToBackOff` and `bufferGrowthFactorBetweenEvaluations` options. The price is latency: a match that completes just after a scan is released at the next one, or at end of stream.

Memory is bounded by `maxBufferLength`, shared with the other strategies (see [Buffer limit](../../../docs/search-strategies.md#buffer-limit)):

```js
new RegexSearchStrategy(/\S+/, {
  maxBufferLength: 16 * 1024,
  onGuardExceeded: () => console.warn("a token passed through in part")
});
```

Each search reads at most `maxBufferLength + 1` code units past a candidate's start. A candidate still unresolved by then passes through as text up to `maxBufferLength` code units from its start, and the search restarts right after, from nothing. `onGuardExceeded` is called (if supplied) for each such release. The default value is 65,536 code units; `Infinity` removes the ceiling.

Every decision depends only on the text, so the result is the same however the input is split, except for a pattern with a backreference, under the limit described in [Backreferences](#️-backreferences). A match is never longer than `maxBufferLength`, and output stays lossless. As for every strategy, what follows the restart is searched on its own:

- **The rest of an over-long match can match.** With a limit of 5, `/\S+/` over `"abcdefghij klm"` releases `abcde`, then matches `fghij` and `klm`. A run of 16 MiB releases the limit at a time, calling `onGuardExceeded` for each release.
- **A match can start inside a released candidate.** With a limit of 4, `/<[^>]*>/` over `"<abcd<g>"` releases `<abcd` and matches `<g>`.
- **A candidate that reads past the limit is released even if its match would be shorter.** The text a lookahead reads counts, as `px` for `/\d+(?=px)/`, and so does a pending alternative that would give way to a shorter one, as for `/a(?:xxxy|)/`.

Where no match can start inside another, as for `/\{\{[^{}]*\}\}/`, the result is the unguarded result with the matches longer than the limit as text.

> [!WARNING]
> A candidate a few MiB long can make `processChunk` throw `RangeError: Maximum call stack size exceeded` on V8 (Node, Deno, Chromium) for some patterns, such as a repeated group like `/(?:\w|-)+/` or a quantified backreference like `/(a)\1+/`: the partial pattern overflows the regexp backtrack stack at a shorter run than the native one, about 4 MiB against 8 MiB for `/(?:\w|-)+/` on Node 24.20. An atom repeated by `*`, `+` or `{n,}`, as in `/\S+/`, does not. See regex-partial-match's [Very long repetitions](https://github.com/TomStrepsil/regex-partial-match/blob/main/docs/caveats.md#very-long-repetitions). The default ceiling keeps every search well short of that, since no search reads more than `maxBufferLength + 1` code units past a candidate's start, even within one chunk; a ceiling of a few MiB, or `Infinity`, can still reach it.

> [!TIP]
> Give the pattern a terminator its own body cannot consume:
>
> ```js
> /foo[A-Z]+bar/;
> ```
>
> `bar` ends the match and `[A-Z]+` cannot eat it, so the match settles as soon as it is complete and nothing is held beyond it. Non-greedy quantifiers (`.+?`) help for the same reason.
>
> Ending in a literal is not sufficient on its own. `/x?\w?b/` ends in `b`, but `\w?` can also consume that `b`, so the match cannot settle until the following character is known.

### ⚠️ Zero-length matches

```js
/\d*/;
/a?/;
/(?=a)/;
```

Problem: A pattern that can match the empty string would leave the scan cursor where it is, because the cursor advances by the length of the match. Left alone, that never terminates.

Such a pattern is accepted, but **a zero-length match is never emitted**. The rule is:

> Zero-length matches are skipped, and your replacement function is never called with one. Everything else matches as [`String.prototype.matchAll`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/String/matchAll) would.

The practical effect is that a nullable pattern matches only where it matches something:

```js
/\d*/;   // matches like /\d+/   — "a12b3c" ➜ "12", "3"
/a?/;    // matches like /a/     — "xaybaaz" ➜ "a", "a", "a"
/(ab)*/; // matches like /(ab)+/
```

Output stays lossless — skipped positions are passed through as ordinary non-matching content — and the same matches are produced however the stream is chunked [^10].

> [!WARNING]
> A pattern that can **only** match empty therefore never matches **anything**, and does so silently: [^11]
>
> ```js
> new RegExp(""); //  never matches
> /(?:)/;         //  never matches
> /(?=a)/;        //  never matches — the lookahead consumes nothing
> /(?!z)/;        //  never matches
> ```

Where a partial match _is_ viable at a position the strategy defers instead of skipping, so `/(a*b)?/` buffers exactly as `/a*b/` does and the limits under [Unbounded Quantifiers](#️-unbounded-quantifiers) apply.

### ⚠️ Surrogate pairs split across chunks

Chunks must not split a surrogate pair. Only whole astral characters are supported, as with [`regex-partial-match`](https://github.com/TomStrepsil/regex-partial-match/blob/main/docs/caveats.md#surrogate-pair-matching). The web byte adapter (`ReplaceContentTransformer`) and the Node adapter decode UTF-8 bytes themselves. For the web text adapter (`ReplaceContentTextTransformer`), decode bytes with a `TextDecoder` (or `TextDecoderStream`, which never emits half a pair) before the stream reaches the transformer. The strategy has no handling for a pair divided across two chunks.

### ⚠️ Strings of several code points (`v` flag)

```js
/\p{RGI_Emoji}/v;
/[\q{abc|de}]/v;
```

In `v` mode, a property of strings such as `\p{RGI_Emoji}`, or a `\q{…}` string in a class, matches a sequence of several code points as one. [`regex-partial-match`](https://github.com/TomStrepsil/regex-partial-match/blob/main/docs/caveats.md#string-properties) matches such a sequence only in full, never part way, so where a chunk ends inside one there is no candidate to hold for the next chunk, and the match is lost. `/\p{RGI_Emoji}/v` matches the flag 🇬🇧 (two code points) in `"b🇬🇧c"`, but not over `"b🇬"` + `"🇧c"`, and `/[\q{abc|de}]/v` matches `abc` in `"xabcy"`, but not over `"xab"` + `"cy"`. `TextDecoderStream` keeps surrogate pairs together, but not these sequences, so it can split one. Classes whose members are single code points, such as `/[\p{Script=Hiragana}]+/v`, are unaffected.

### ✅ Supported Features

- 🔤 [Literal characters](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Literal_character) / simple patterns: `/test/`
- 👀 [Lookahead assertions](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Lookahead_assertion) (positive only): `/foo(?=bar)/` (see [caveats](#️-positive-lookaheads) above)
- 🔢 [Quantifiers](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Regular_expressions/Cheatsheet#quantifiers): `/a{2,4}/`, `/b*?/`, `/c+/` (with caveats above for potential split matching, etc.)
- 📋 [Character classes](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Character_class): `/[a-z]/`
- 🔣 [Character escapes](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Character_escape): (`\n`, `\t`, `\x61`, `\u0061`, `\u{1F600}`)
- 🧩 [Character class escapes](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Character_class_escape): `/\w+/`, `/\d{3}/`
- 🌐 [Unicode character class escapes](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Unicode_character_class_escape): `/\p{Script_Extensions=Latin}+/u`
- 🧮 [Unicode sets (`v` flag)](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/RegExp/unicodeSets): (`/[\p{Lowercase}&&\p{Script=Greek}]/v`) (see [caveats](#️-strings-of-several-code-points-v-flag) above)
- 🔀 [Disjunctions](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Disjunction): `/cat|dog/`
- 👥 [Non-capturing groups](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Non-capturing_group): `/(?:hello)+/`
- 👪 Capturing groups (🫥 [unnamed](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Capturing_group) and 📛 [named](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Named_capturing_group)): `/(hello|hi) there (?<name>.+?)/`
- 🔙 [Backreferences](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Regular_expressions/Backreference) (numbered and named): `/(.+?) \1/`, `/(?<foo>.)\k<foo>/` (see [caveats](#️-backreferences) above)
- 🗂️ [Indices](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Regular_expressions/Groups_and_backreferences#using_groups_and_match_indices) [^12]: `/foo/d`

## Credits

See [credits](https://github.com/TomStrepsil/regex-partial-match/blob/main/README.md#-credits) for `regex-partial-match`.

[^1]: After significant performance degradation was observed when attempting [knuth-morris-pratt](https://en.wikipedia.org/wiki/Knuth%E2%80%93Morris%E2%80%93Pratt_algorithm) for static string partial matching, the project has prioritised innate matching capabilities of the language.

[^2]: Checking measured around 1.3x slower on nearly every content shape, and 2.2x on `/\S+/`, for no gain in time.

[^3]: The partial regex never returns `null`. Every atom is rewritten as `(?:atom|$(?![\s\S]))`, except that an atom under `*`, `+` or `{n,}` keeps that branch only for its minimum count and runs the rest as a native loop (see [Partial Match Transformation](#partial-match-transformation)). The second alternative — the truncation marker — matches the empty string at end-of-haystack, so the whole pattern can always match there with zero length, so "nothing viable" surfaces as that zero-length match. It is deferred like any other edge candidate, but buffering from end-of-haystack holds nothing, so the whole remainder is emitted.

[^4]: Before `regex-partial-match` 2.2.0, `exec` could return a native match that ignored a higher-priority alternative still running out of input through a backreference, so the candidate ended short of the edge: `/(a)\1b|a/` on `"aa"` returned `"a"`. `hitEnd()` was consulted for backreference patterns to catch that. 2.2.0's `exec` prefers the alternative that ran out, returning `"aa"`, so the probe is no longer run for backreferences.

[^5]: Likewise `/a(?=(?:b(?:x|(c))d|b))/` is held while the higher-priority branch is still viable.

[^6]: `(?![\s\S])` asserts "no character exists at the current position" — a claim about content already in hand, decidable immediately from the buffer as it stands, never contingent on anything still to arrive. It isn't looking _ahead_ into unseen content at all; it's a boundary check on the known buffer, spelled as a negative lookahead only because that's the native way to express "and nothing follows." It's also confined to the _partial_-match regex, never the original/complete-match regex — its only job is answering "could this still become a match with more input," a permissive buffering decision, not a definitive pass/fail on the match itself. Where it applies, a false positive there just means "keep buffering a little longer," not an incorrectly emitted match. The same reasoning is why `(?=...)` (positive lookahead) is fully supported (see [Supported Features](#-supported-features)) but `(?!...)` isn't: a positive lookahead's own atoms get the same "or buffer more" treatment as the rest of the pattern, so there's no predictive claim being smuggled in. The catch is that the assertion is zero-width, so that "buffer more" has to be read out of the assertion explicitly rather than from where the match ends — see [Lookahead Confirmation](#lookahead-confirmation).

[^7]: Each internal `exec()` call runs against a fresh substring starting where the last match ended, but `lastIndex` (set by the previous `g`/`y` call) is left pointing at an offset within the _previous, longer_ substring. Reused verbatim as an offset into the new, shorter one, it can point past a real match — which then gets flushed as ordinary non-match content instead of surfacing as a match. `y` compounds this: it also refuses to scan forward from `lastIndex` at all, so a match anywhere but exactly there is missed even on the first call.

[^8]: A/B/B/A against the tree before the settle rule. With the confirmation removed, that shape reports 42 matches where a non-streaming `matchAll` over the same content finds 40, so it doubles as a guard on it.

[^10]: A skipped zero-length match advances the cursor by one **code point**, as `matchAll` does with the `u` or `v` flag, so no non-match segment ends between the two halves of a surrogate pair. Without those flags `matchAll` advances by one code unit. That only makes a difference to a pattern that can match a lone low surrogate (e.g. `/a*|\uDE00/`): this strategy skips the second half of the pair, where `matchAll` would match it.

[^11]: These are almost always a mistake. Nothing is thrown, because deciding "can this pattern _only_ match empty" requires parsing the pattern rather than testing it — `/(?=a)/.test("")` is `false`, and `/a?/.test("")` is `true` despite `/a?/` being perfectly usable.

[^12]: See note within [algorithm overview](#algorithm-overview) regarding indices mapping.

[^13]: The `carets` module is never needed: any `^`, and the `m` flag, are [rejected](#-boundary-assertions) whatever the module set. A `core` pattern containing `^` in a group, or after other input under `m`, is refused at your own construction with `TypeError: Needs the carets module` instead, before the strategy can reject it as "the ^ and $ anchors are not supported". Either way the pattern is refused; only the message differs. Likewise, a backreference pattern built from `core` throws `TypeError: Needs the backreferences module`. See `regex-partial-match`'s [Choosing an entry point](https://github.com/TomStrepsil/regex-partial-match#choosing-an-entry-point) for the full rules.
