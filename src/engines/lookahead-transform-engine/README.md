# LookaheadTransformEngine

A protocol-agnostic engine for I/O-bound replacements where the `SerialTransformEngine` would stall on each asynchronous replacement before scanning for the next, even when matches could be processed concurrently.

`LookaheadTransformEngine` scans ahead and **initiates** later matches' replacement work while earlier ones are still pending, with:

- 🔗 **In-order output** — chunks still emit in source order; a fast later replacement never overtakes a slow earlier one.
- 🚦 **Pluggable concurrency control** — a `ConcurrencyStrategy` decides when (and in what order) queued work is dispatched. Two built-ins:
  - `SemaphoreStrategy(limit)` — FIFO arrival-order, bounded concurrency
  - `PriorityQueueStrategy(limit, comparator)` — heap-backed, tree-aware
- 🪆 **Recursive composition** — opt in per-match via the `nested()` sentinel to re-scan a replacement's output with a child engine sharing the same concurrency budget.

Each engine instance owns its scanning state, so construct a fresh instance per input stream.

Wrap it in `ReplaceContentTransformer` (from `replace-content-transformer/web`) for WHATWG streams, or `ReplaceContentTransform` (from `replace-content-transformer/node`) for Node `.pipe()` pipelines.

See [Pipelined async replacement](../../../docs/recipes.md#pipelined-async-replacement) for a WHATWG example, and [Node streams](../../../docs/adapters.md#node-streams) for a Node.js pipeline.

## Recursive Replacement

Replacements whose output may itself contain further matches can be re-scanned recursively by returning `nested(source)` instead of the raw source. The engine spawns a child sharing the same search strategy, concurrency strategy, and replacement function — so nested work competes for the same budget and is ordered across nesting levels by the scheduler.

The `replacement` callback receives a `LookaheadReplacementContext` as its second argument: `{ matchIndex, streamIndices, signal, depth }`. `depth` is `0` for top-level matches and increments by `1` per `nested()` level — the natural place to guard against unbounded recursion or vary behaviour by nesting level:

```typescript
import { ReplaceContentTransformer } from "replace-content-transformer/web";
import {
  LookaheadTransformEngine,
  PriorityQueueStrategy,
  nested,
  streamOrder,
  searchStrategyFactory
} from "replace-content-transformer";

// Earlier-in-output-stream work is prioritised (via LCA in the slot tree).
// depth guards against fetched fragments that themselves contain <esi:include>.
const transformer = new ReplaceContentTransformer(
  new LookaheadTransformEngine({
    searchStrategy: searchStrategyFactory(["<esi:include", "/>"]),
    concurrencyStrategy: new PriorityQueueStrategy(8, streamOrder),
    replacement: async (match, { depth, signal }) => {
      const {
        groups: { url }
      } = /src="(?<url>[^"]+)"/.exec(match)!;
      const { body } = await fetch(url, { signal });
      // Re-scan one level deep; emit verbatim beyond that.
      return depth === 0 ? nested(body!) : body!;
    }
  })
);
```

See the [recipes](../../../docs/recipes.md#pipelined-async-replacement) for more usage.

> [!IMPORTANT]
> When a child engine errors, any chunks it had already enqueued into its internal buffer are yielded to the outer drain loop before the error is thrown. The outer stream may therefore emit partial output before the rejection surfaces — this is intentional, preserving the "emit what you have" semantics consistent with the rest of the drain loop.

### Comparators

- **`streamOrder`** (default) — dispatches earlier-in-output-stream work first, via lowest-common-ancestor in the slot tree. Best when users see output progressively and earlier chunks matter more.
- **`breadthFirst`** — dispatches shallower work before deeper work. Best when you want all level-N sibling requests fired before any level-N+1 begins (e.g. parallel fan-out at the top level).

> [!NOTE]
> `breadthFirst` only diverges from `SemaphoreStrategy` (FIFO) when the dispatch queue contains slots at _different depths simultaneously_. With instantly-available input, the scanner queues all top-level matches before any replacement resolves to expose children, so the queue never mixes depths and the two strategies make identical choices. Divergence requires slow-arriving input (so child slots queue up alongside later top-level slots) and a saturated concurrency budget — see the `Nested-streaming` benchmark scenario for a worked example. On flat (non-nested) inputs, `breadthFirst` is always equivalent to FIFO.

Implement `NodeComparator` for custom policies.

## Backpressure and `highWaterMark`

Internally the engine runs two concurrent loops — a **scanner** (driven by each `write()` call as chunks arrive) and a **drainer** (emitting to downstream in stream order) — connected by a bounded queue of slots. The `highWaterMark` option caps how many slots the scanner may buffer ahead of the drainer:

```typescript
new LookaheadTransformEngine({
  searchStrategy,
  replacement,
  concurrencyStrategy: new SemaphoreStrategy(8),
  highWaterMark: 32 // default
});
```

When the queue is full, the scanner stops at the next match and suspends until the drainer frees a slot; that pauses upstream pulls — so memory use is bounded even if downstream stalls. With `ReplaceContentTransform`, `ReplaceContentStream` or `ReplaceContentTextStream`, the drainer itself waits while their output is full, before its next slot or the next piece of a replacement, so the queue fills and replacements are called only for the matches already queued: up to the concurrency limit, or, from a concurrency of 2, all of them for `nested()` replacements, which [keep one slot](#the-slot-kept-for-nested-content) between them once they return. Until then, the scanner schedules each match it finds without waiting. The text before a match is queued as one slot with it, so the queue holds at most two slots beyond `highWaterMark`. Concurrency is bounded by the `ConcurrencyStrategy`; queued **output** is bounded by `highWaterMark` + 2 slots.

To opt into unfettered dispatch initiation, use `new SemaphoreStrategy(Infinity)` explicitly.

Pick higher values to absorb burstier input (more pipelining, more memory); lower values to tighten the memory ceiling. `32` covers typical transclusion use-cases - for example, an Akamai EdgeWorkers `responseProvider` is [capped at 50 total sub-requests and 5 parallel](https://techdocs.akamai.com/edgeworkers/docs/resource-tier-limitations) (Basic/Dynamic tier); a 15-fragment document produces roughly 31 queued slots (text and match interleaved), which fits without scanner stalls. Set `highWaterMark` to two below your platform's sub-request ceiling if your documents routinely approach it, and pair `SemaphoreStrategy` with the platform's parallel limit.

## Slot lifetime

A concurrency slot is held across the **entire active lifetime** of a replacement: from before `await replacement(match)` until the producer pulls the last chunk from the returned `AsyncIterable`. The strategy bounds _concurrent iterables_, not just request initiation.

For a typical `fetch`-based replacement this means:

| Phase                                                   | Covered by slot?                                                           |
| ------------------------------------------------------- | -------------------------------------------------------------------------- |
| Initiation (DNS, TCP/TLS, request headers, **TTFB**)    | ✅ yes                                                                     |
| Body streaming (response chunks pulled by the producer) | ✅ yes                                                                     |
| Released                                                | When the producer iterator reports `done: true` (or throws, or is aborted) |

Two cases release the slot earlier than the body's natural end:

- **`Nested` handoff** — returning `nested(body)` releases the parent's slot at return time, unless the engine [keeps it](#the-slot-kept-for-nested-content) for the nested content. The nested body is re-scanned by a child engine, and each match found within acquires its own slot. This matches "one subrequest = one slot" counting models without double-counting at composition boundaries.
- **Replacement-function rejection** — if `replacement()` throws, the slot is released before the error propagates.

This makes the dial directly map to platform limits like ["max N parallel sub-requests"](https://techdocs.akamai.com/edgeworkers/docs/resource-tier-limitations): set the `SemaphoreStrategy` / `PriorityQueueStrategy` concurrency to N and no more than N replacement iterables will be alive at once.

> [!CAUTION]
> A replacement that waits for a later match to be replaced, such as a table of contents waiting for the headings after it, can deadlock. Replacements keep their slots until their output is read, in stream order, and the scanner stops at `highWaterMark`, so the later match may never start. With the built-in strategies, waiting only for earlier matches is safe. To wait for later ones, set the concurrency and `highWaterMark` to `Infinity` and limit expensive work, such as `fetch` calls, inside the replacement, at the cost of holding the rest of the input in memory. Matches in `nested()` content can't be waited for, as it is searched only once output reaches it.

### The slot kept for nested content

Matches in nested content are found only once output reaches it, when later matches may hold every slot until output reaches them too. So from when the first `nested()` replacement returns until the last has been emitted, the engine keeps one slot, however many are nested and however deeply, for the replacement being emitted.

This leaves one slot fewer for matches further ahead, so a replacement that [waits for a later match](#slot-lifetime) can deadlock at a higher concurrency. With a concurrency of 1, no later match starts while a `nested()` replacement is waiting or being emitted.

A match started in the kept slot passes the request it made for a slot of its own to the next match found in nested content, or releases the slot if it is granted first, so waiting requests don't grow with nested content. A custom strategy therefore sees fewer requests than there are matches, and one that delays grants, such as a rate limiter, doesn't delay a match started in the kept slot.

### Caveats

- **Total-call quotas** (e.g. [Akamai's "50 subrequests per worker"](https://techdocs.akamai.com/edgeworkers/docs/resource-tier-limitations#:~:text=Maximum%20number%20of%20HTTP%20sub%2Drequests%20allowed%20for%20responseProvider)) are not enforced by the strategy — the slot count caps _parallelism_, not _lifetime totals_. Track your own count from the replacement function and abort via the standard `AbortController` path when the budget is exhausted.
- **Drain-loop serialisation is unchanged** — the in-order drainer still pulls one slot's iterable at a time, so a slow earlier body can hold the entire output stream behind it. This is a property of in-order delivery, independent of slot accounting.
- **Avoid releasing early via `nested()` if you intended the parent's body to count** — `nested()` signals "my part is done; subsequent work is the child's problem." If your replacement is a single fetch whose body should count towards the limit, return the body directly rather than wrapping it in `nested()`.

## Cancellation

### Stream teardown

`ReplaceContentTransformer` and `ReplaceContentTextTransformer` honour WHATWG `Transformer.cancel()` through the normal stream-teardown path — each forwards to `engine.cancel?.()` if present. `ReplaceContentTransform` does the same when the Node stream is destroyed before it ends (e.g. by `destroy()`, a failed `pipeline()` or an aborted `{ signal }`). The engine then cancels each `ReadableStream` replacement or `nested()` source it has called, such as a `fetch` body, whether or not it is being read, and closes any other async iterable once it next settles. `cancel()` also aborts the `signal` in each replacement's context. Pass it to `fetch` to stop a request whose response hasn't arrived yet, and to a source the engine can't cancel itself, such as a Node `Readable` through `addAbortSignal`, which it could otherwise close only at its next chunk. See [Stream cancellation](../../../docs/cancellation.md#stream-cancellation-the-context-signal) for when a WHATWG stream passes a cancel on.

### Stopping new replacements (`stopReplacingSignal`)

When aborted, the **scanner** stops calling `replacement()`, and stops searching at the next match the strategy reports, or at the next chunk if none comes first, so an abort raised during a chunk's scan, such as from `onGuardExceeded`, lets the scan carry on until then. From there, what is left of the current chunk and whatever the strategy holds are emitted verbatim as one chunk, and later chunks pass through unchanged. No replacement is called once the signal has fired: a match scheduled earlier whose replacement has not been called, such as one still waiting for a concurrency slot, is emitted verbatim via `matchToString` when the drain loop reaches it, without waiting for the slot. Replacements already called run to completion unaffected. One that fails with the signal's `reason` or an `AbortError`, or with an error with either in its `cause` chain, as a `fetch` passed the signal does, ends there instead of erroring the stream: its match is emitted verbatim if it had produced nothing, and otherwise only what it produced. A `nested()` source that fails this way ends its child engine, which emits what it has already been given, scanned under the same signal.

The content of a [`nested()`](#recursive-replacement) replacement is re-scanned under the same signal, so a replacement already called can still have its own matches emitted verbatim: those whose replacement had not been called when the signal fired, and any in content the child engine had not yet scanned.

Whether a match scanned just before the signal fires has had its replacement called depends on how quickly the `ConcurrencyStrategy` grants it a slot, so don't rely on either outcome for a match scheduled in the same tick as the abort.

```typescript
const abortController = new AbortController();
const engine = new LookaheadTransformEngine({
  searchStrategy,
  replacement,
  concurrencyStrategy: new SemaphoreStrategy(8),
  stopReplacingSignal: abortController.signal
});
```

### Abandoning pending work (`abandonPendingSignal`)

When aborted, **both the scanner and the drain loop** switch mode:

- **Scanner** — stops calling `replacement()`, and stops searching at the next match the strategy reports or the next chunk, the same as `stopReplacingSignal`. The rest of the input passes through as raw text.
- **Drain loop, queued slot** — the drain loop hasn't started consuming the slot's output, whether or not the replacement function has returned. The raw matched text is emitted in its place straight away and the slot's concurrency permit is released. Once the replacement function has returned, a `ReadableStream` replacement is cancelled, and any other async iterable is closed in the background once it next settles, so a `finally` in a replacement generator still runs. The `signal` in the replacement's context aborts, including for a `nested()` replacement whose source hasn't begun to be read.
- **Drain loop, currently draining** — the drain loop has already begun iterating the slot's iterable. It is allowed to run to completion; all replacement chunks are emitted normally, and the `signal` in its context doesn't abort. No partial output, no substitution.

```typescript
const abortController = new AbortController();
const engine = new LookaheadTransformEngine({
  searchStrategy,
  replacement,
  concurrencyStrategy: new SemaphoreStrategy(8),
  abandonPendingSignal: abortController.signal
});
```

### Combining both signals

`abandonPendingSignal` implies scan-loop bypass — when it fires, the scanner also stops calling `replacement()`, the same as if `stopReplacingSignal` had fired. This is intentional: there is no useful combination where you abandon the backlog but keep scheduling new work. Internally, the engine combines both signals with `AbortSignal.any()` to drive the scan loop.

| Signal                 | Stops scanning | Slots whose replacement was not called | Slots whose replacement was called                             |
| ---------------------- | -------------- | -------------------------------------- | -------------------------------------------------------------- |
| `stopReplacingSignal`  | ✅             | Original text                          | Drain normally                                                 |
| `abandonPendingSignal` | ✅ (implied)   | Original text                          | Original text, unless the drain loop is already streaming them |

The two signals can be on separate controllers when you want staged shutdown — stop scanning first, then decide later whether to also abandon the queue:

```typescript
const stopAbortController = new AbortController();
const abandonAbortController = new AbortController();

const engine = new LookaheadTransformEngine({
  searchStrategy,
  replacement,
  concurrencyStrategy: new SemaphoreStrategy(8),
  stopReplacingSignal: stopAbortController.signal,
  abandonPendingSignal: abandonAbortController.signal
});

// Later: stop calling replacements, let those already called drain normally.
stopAbortController.abort();

// Even later, if needed: also clear the remaining queue.
abandonAbortController.abort();
```

Or pass the same controller to both when a single abort should do everything:

```typescript
const abortController = new AbortController();
const engine = new LookaheadTransformEngine({
  ...
  stopReplacingSignal: abortController.signal,
  abandonPendingSignal: abortController.signal
});

// Later: abortController.abort() stops both scanning and draining simultaneously.
```
