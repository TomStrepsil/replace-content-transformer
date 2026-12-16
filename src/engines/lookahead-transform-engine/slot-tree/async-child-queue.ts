import type { SlotNode } from "./types.ts";

/**
 * A bounded single-producer / single-consumer async channel of
 * {@link SlotNode}s.
 *
 * - `offer()` buffers the node, or hands it straight to a waiting consumer.
 * - `full` is whether the queue holds more than `limit` nodes and is open.
 * - `holds()` is whether a buffered node, not yet taken by the consumer,
 *   passes the test given.
 * - `room()` resolves once the queue is no longer `full`.
 * - `push()` offers the node, then waits for room. A node pushed before
 *   `close()` is always drained.
 * - `close()` signals end-of-stream; any waiting consumer is resolved
 *   with `{ done: true }`.
 * - Iteration yields nodes in push order and terminates after `close()`
 *   once the buffered nodes are drained.
 *
 * Backpressure for the lookahead transformer is implemented by `offer()`
 * and `room()`: when the scanner runs ahead of the drainer, the queue fills,
 * the scanner stops at the next match and waits for a consumer pull.
 */
export class AsyncChildQueue<TNode extends SlotNode = SlotNode> implements AsyncIterable<TNode> {
  readonly #limit: number;
  readonly #buffer: TNode[] = [];
  readonly #pendingProducers: Array<() => void> = [];
  readonly #pendingConsumers: Array<(result: IteratorResult<TNode>) => void> = [];
  #closed = false;

  constructor(limit: number) {
    this.#limit = limit;
  }

  get full(): boolean {
    return this.#buffer.length > this.#limit && !this.#closed;
  }

  offer(node: TNode): void {
    if (this.#closed) {
      throw new Error("Cannot push to a closed AsyncChildQueue");
    }
    const waitingConsumer = this.#pendingConsumers.shift();
    if (waitingConsumer) {
      waitingConsumer({ value: node, done: false });
      return;
    }
    this.#buffer.push(node);
  }

  holds(isNode: (node: TNode) => boolean): boolean {
    return this.#buffer.some(isNode);
  }

  async room(): Promise<void> {
    while (this.full) {
      await new Promise<void>((resolve) => this.#pendingProducers.push(resolve));
    }
  }

  async push(node: TNode): Promise<void> {
    this.offer(node);
    await this.room();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    while (this.#pendingConsumers.length > 0) {
      this.#pendingConsumers.shift()!({ value: undefined, done: true });
    }
    while (this.#pendingProducers.length > 0) {
      this.#pendingProducers.shift()!();
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<TNode, void, undefined> {
    while (true) {
      if (this.#buffer.length > 0) {
        const node = this.#buffer.shift()!;
        // Wake a waiting producer — capacity has freed up
        this.#pendingProducers.shift()?.();
        yield node;
        continue;
      }
      if (this.#closed) {
        return;
      }
      const next = await new Promise<IteratorResult<TNode>>((resolve) =>
        this.#pendingConsumers.push(resolve)
      );
      if (next.done) return;
      yield next.value;
    }
  }
}
