import type { SlotTreeNode } from "../slot-tree/types.ts";

/**
 * Controls when (and in what order) iterable slot work is dispatched,
 * and bounds the number of *in-flight* replacement iterables — not just
 * initiation.
 *
 * The engine calls {@link ConcurrencyStrategy.acquire} at most once per match.
 * The returned promise resolves to a `release` function once the
 * strategy grants a slot; the engine then awaits the replacement
 * function, drains its iterable, and finally calls `release()` when the
 * producer has pulled the last chunk (or earlier on `Nested` handoff
 * or replacement-fn rejection). `release()` is idempotent.
 *
 * While a `Nested` replacement waits to be emitted, the engine keeps one
 * granted slot for the replacement being emitted. A match that starts in
 * it doesn't wait for its own slot: the next match found in nested content
 * takes over its request, keeping the place of the `node` it was made with,
 * or the slot is released as soon as it is granted if there is none. So no
 * more slots are in use than the strategy has granted.
 */
export interface ConcurrencyStrategy {
  acquire(node: SlotTreeNode): Promise<() => void>;
}
