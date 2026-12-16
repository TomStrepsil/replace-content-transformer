import type { ConcurrencyStrategy } from "./concurrency-strategy/types.ts";
import type { EngineSlotNode, SlotPermit } from "./slot-permit.ts";

type Release = () => void;

interface WaitingMatch {
  start: (release: Release) => void;
  fail: (error: unknown) => void;
}

export interface SlotRequest {
  waiting: WaitingMatch | undefined;
}

function forgetContent(node: EngineSlotNode): void {
  node.getOriginalContent = undefined;
  node.iterable = undefined;
  node.permit = undefined;
  node.replacement = undefined;
}

type Emitting = Pick<EngineSlotNode, "permit">;

export class SlotAllocator {
  readonly #strategy: ConcurrencyStrategy;
  readonly #spareRequests = new Set<SlotRequest>();
  #nestedToEmit = 0;
  #kept: Release | undefined;
  #lent = false;
  #emitting: Emitting | undefined;

  constructor(strategy: ConcurrencyStrategy, emitting: Emitting) {
    this.#strategy = strategy;
    this.#emitting = emitting;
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
    this.#strategy.acquire(node).then(
      (release) => {
        const settled = this.#settle(request);
        if (settled === undefined) release();
        else settled.start(release);
      },
      (error: unknown) => this.#settle(request)?.fail(error)
    );
    node.request = request;
  }

  keep(release: Release): void {
    this.#nestedToEmit++;
    if (this.#kept === undefined) this.#kept = release;
    else release();
  }

  lendTo(head: EngineSlotNode): void {
    this.#emitting = head;
    if (!this.#lendable) return;
    const { permit, request } = head;
    if (permit !== undefined) {
      this.#swapInto(permit);
      return;
    }
    if (request?.waiting === undefined) return;
    const { start } = request.waiting;
    request.waiting = undefined;
    this.#spareRequests.add(request);
    start(this.#lend());
  }

  lendToEmitting(): void {
    const permit = this.#emitting?.permit;
    if (permit !== undefined && this.#lendable) this.#swapInto(permit);
  }

  finishEmitting(slot: EngineSlotNode): void {
    if (slot.permit?.handedOff) this.#nestedToEmit--;
    this.#releaseIfUnneeded();
    forgetContent(slot);
  }

  abandon(): void {
    this.#nestedToEmit = 0;
    this.#releaseIfUnneeded();
  }

  get #lendable(): boolean {
    return this.#kept !== undefined && !this.#lent;
  }

  #swapInto(permit: SlotPermit): void {
    if (permit.holdsSlot) permit.swapSlot(this.#lend());
  }

  #lend(): Release {
    this.#lent = true;
    return () => {
      this.#lent = false;
    };
  }

  #settle(request: SlotRequest): WaitingMatch | undefined {
    const { waiting } = request;
    request.waiting = undefined;
    this.#spareRequests.delete(request);
    return waiting;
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
