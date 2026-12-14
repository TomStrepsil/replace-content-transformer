import type { ConcurrencyStrategy } from "./concurrency-strategy/types.ts";
import type { EngineSlotNode } from "./slot-permit.ts";

type Release = () => void;

interface WaitingMatch {
  start: (release: Release) => void;
  fail: (error: unknown) => void;
}

export interface SlotRequest {
  waiting: WaitingMatch | undefined;
}

export class SlotAllocator {
  readonly #strategy: ConcurrencyStrategy;
  readonly #spareRequests = new Set<SlotRequest>();
  #nestedToEmit = 0;
  #kept: Release | undefined;
  #lent = false;

  constructor(strategy: ConcurrencyStrategy) {
    this.#strategy = strategy;
  }

  request(node: EngineSlotNode, start: WaitingMatch["start"], fail: WaitingMatch["fail"]): void {
    const waiting = { start, fail };
    const spare = this.#takeSpareRequest();
    if (spare !== undefined) {
      spare.waiting = waiting;
      node.request = spare;
      return;
    }
    const request: SlotRequest = { waiting };
    node.request = request;
    this.#strategy.acquire(node).then(
      (release) => {
        this.#spareRequests.delete(request);
        if (request.waiting === undefined) release();
        else request.waiting.start(release);
      },
      (error: unknown) => {
        this.#spareRequests.delete(request);
        request.waiting?.fail(error);
      }
    );
  }

  keep(release: Release): void {
    this.#nestedToEmit++;
    if (this.#kept === undefined) this.#kept = release;
    else release();
  }

  lendTo(head: EngineSlotNode): void {
    if (this.#kept === undefined) return;
    const { permit, request } = head;
    if (permit !== undefined) {
      if (permit.holdsSlot) permit.swapSlot(this.#lend());
      return;
    }
    if (request?.waiting === undefined) return;
    const { start } = request.waiting;
    request.waiting = undefined;
    this.#spareRequests.add(request);
    start(this.#lend());
  }

  finishEmitting(slot: EngineSlotNode): void {
    if (slot.permit?.handedOff) this.#nestedToEmit--;
    this.#releaseIfUnneeded();
  }

  abandon(): void {
    this.#nestedToEmit = 0;
    this.#releaseIfUnneeded();
  }

  #lend(): Release {
    this.#lent = true;
    return () => {
      this.#lent = false;
    };
  }

  #takeSpareRequest(): SlotRequest | undefined {
    const [request] = this.#spareRequests;
    if (request !== undefined) this.#spareRequests.delete(request);
    return request;
  }

  #releaseIfUnneeded(): void {
    if (this.#nestedToEmit > 0 || this.#lent) return;
    const release = this.#kept;
    this.#kept = undefined;
    release?.();
  }
}
