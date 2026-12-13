/** Bounded FIFO ring buffer that overwrites oldest entries in place when full. */
export class EventRing<T> {
  private buf: T[] = [];
  private next = 0;
  private readonly capacity: number;

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("capacity must be a positive integer");
    }
    this.capacity = capacity;
  }

  get length(): number {
    return this.buf.length;
  }

  push(value: T): void {
    if (this.buf.length < this.capacity) {
      this.buf.push(value);
      return;
    }
    this.buf[this.next++] = value;
    if (this.next === this.capacity) {
      this.next = 0;
    }
  }

  clear(): void {
    this.buf = [];
    this.next = 0;
  }

  drain(): T[] {
    const { buf, next } = this;
    this.buf = [];
    this.next = 0;
    if (!next) return buf;
    const tail = buf.slice(next);
    buf.length = next;
    return tail.concat(buf);
  }
}
