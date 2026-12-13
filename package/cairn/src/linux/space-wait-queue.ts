// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.

type RankedWaiter = {
  readonly basePriority: number;
  readonly enqueuedAt: number;
  readonly seq: number;
};

/** One FIFO per PRIORITY_RANK. The map also preserves original enqueue order. */
export class SpaceWaitQueue<T extends RankedWaiter> {
  private readonly links = new Map<T, { prev?: T; next?: T }>();
  private readonly heads: (T | undefined)[] = [];
  private readonly tails: (T | undefined)[] = [];
  private firstAt = 0;
  private lastAt = -Infinity;
  private lastSeq = -Infinity;
  private fullScan = false;

  constructor(private readonly score: (waiter: T, nowMs: number) => number) {}

  get length(): number {
    return this.links.size;
  }

  enqueue(waiter: T): void {
    if (this.links.has(waiter)) throw new Error("duplicate space waiter");
    const { basePriority: rank, enqueuedAt, seq } = waiter;
    if (!this.length) this.firstAt = enqueuedAt;
    // Clock rollback or reentrant hook: head dominance can no longer be
    // assumed. Stay in insertion-order scan mode until this queue drains.
    if (
      !Number.isFinite(enqueuedAt) ||
      (this.length && (enqueuedAt < this.lastAt || seq <= this.lastSeq))
    ) {
      this.fullScan = true;
    }
    this.lastAt = enqueuedAt;
    this.lastSeq = seq;
    const prev = this.tails[rank];
    if (prev) this.links.get(prev)!.next = waiter;
    else this.heads[rank] = waiter;
    this.tails[rank] = waiter;
    this.links.set(waiter, { prev });
  }

  peek(nowMs: number): T | undefined {
    // Within a rank, an older head gets at least the same aging boost
    // as any successor and wins ties by sequence.
    // Even finite injected clocks can overflow when computing elapsed time.
    const candidates =
      this.fullScan || !Number.isFinite(nowMs - this.firstAt)
        ? this.links.keys()
        : this.heads;
    let best: T | undefined;
    let bestScore = -Infinity;
    for (const item of candidates) {
      if (!item) continue;
      const score = this.score(item, nowMs);
      if (
        !best ||
        score > bestScore ||
        (score === bestScore && item.seq < best.seq)
      ) {
        best = item;
        bestScore = score;
      }
    }
    return best;
  }

  /** Remove the exact peek result without sampling the clock or scoring again. */
  take(waiter: T): T | undefined {
    const link = this.links.get(waiter);
    if (!link) return undefined;
    const { prev, next } = link;
    if (prev) this.links.get(prev)!.next = next;
    else this.heads[waiter.basePriority] = next;
    if (next) this.links.get(next)!.prev = prev;
    else this.tails[waiter.basePriority] = prev;
    this.links.delete(waiter);
    if (!this.length) this.fullScan = false;
    return waiter;
  }

  cancel(waiter: T): boolean {
    return this.take(waiter) !== undefined;
  }
}
