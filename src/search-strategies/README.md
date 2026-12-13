# Search Strategies

This directory contains search strategies for finding and matching patterns in streaming content. Each strategy handles patterns that may span chunk boundaries.

These strategies have been chosen from an array of alternatives (see [benchmarking](#-benchmark-strategies)). The "string anchor" is 1.3–2.7x faster than the regex strategy on the same patterns in the algorithm benchmarks, and about 30x with 16 KB chunks and no matches, so should be preferred unless more complex matching is required. See [why it uses smart buffering](./string-anchor/README.md#why-smart-buffering).

## 🪝 String Anchor (N-Token Sequential Matching)

**[`StringAnchorSearchStrategy`](./string-anchor/README.md)** - a looped `indexOf` over anchors

Single or Multiple-token sequential matching using smart buffering (only when the tail of a chunk might be the prefix of a match). Uses native `indexOf` for fast exact string matching. Ideal for matching patterns like `{replace me}`, `[START]...[END]` or more complex multi-delimiter sequences.

- **Algorithm**: Selective buffering with sequential token matching
- **Performance**: O(n+m), very fast due to native `indexOf` optimisations
- **Use Case**: Single or Sequential multi-delimiter patterns in streaming content
- **Exported As**: `StringAnchorSearchStrategy`

## ⚖️ Balanced Pair (Nesting-Aware Matching)

**[balanced-pair](./balanced-pair/README.md)** - Nesting-aware delimiter matching strategy implementation

Matches opening/closing delimiters where nesting is meaningful: the match only completes once every inner opening has a corresponding closing. Built on top of `StringAnchorSearchStrategy`, adding a nesting-level counter that keeps the match open until the outermost pair is balanced.

- **Algorithm**: Nesting-level tracking over sequential anchor matching
- **Performance**: O(n+m) for scanning + O(k) per match increment to count inner openings (k = length of new match content)
- **Use Case**: Balanced/nested structures — parentheses, braces, custom multi-character delimiters
- **Exported As**: `BalancedPairSearchStrategy`

## 🧠 Regex

**[regex](./regex/README.md)** - Pattern matching using regular expressions

[Regular expression](https://en.wikipedia.org/wiki/Regular_expression) matching with partial match detection for smart buffering. Handles complex patterns, wildcards, and character classes that span chunk boundaries.

- **Algorithm**: Partial regex matching with buffering of prefix matches
- **Performance**: O(n×p), variable depending on pattern complexity
- **Use Case**: Complex patterns, wildcards, character classes
- **Exports**: `RegexSearchStrategy`, and `LeanRegexSearchStrategy` for a smaller bundle (see [Lean Bundles](./regex/README.md#lean-bundles))

Every strategy holds back no more than `maxBufferLength` code units (65,536 by default) awaiting a decision. See [Buffer limit](../../docs/search-strategies.md#buffer-limit), including [what `onGuardExceeded` can do](../../docs/search-strategies.md#what-onguardexceeded-can-do).

## 🧺 Held Content

Every strategy's state holds the content received but not yet reported in a `HeldText`, which joins each chunk to what it holds, and reports text and matches to the engine's sink in order:

- **When a scan finishes**, or it or a sink call throws, it keeps exactly what is unreported, with its stream offset. A small tail of a large chunk is kept as a copy, as a slice would keep the whole chunk in memory until the next one arrives.
- **When a scan stops at a match**, it keeps the whole text and how much of that is reported, for the search to carry on from there without slicing the rest at every match. Once little or nothing is left to search, it keeps only that, as if the scan had finished.

## 📊 Benchmark Strategies

Additional search strategy implementations exist for performance comparison and algorithmic research. These are **not part of the public API** but are maintained as [reference implementations](../../test/benchmarks/references/README.md) alongside the benchmarks, for optimisation insights and algorithm comparison.
