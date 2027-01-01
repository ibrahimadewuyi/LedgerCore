import type { Counter } from '../redis/redis.service.ts';
import { WINDOW_MS } from './limits.ts';

export const MEMORY_CAPACITY = 100_000;

/** The counters of this process. They know every attempt it received, whatever happens to Redis. */
export class MemoryCounters {
  // Every counter lasts equally long and is added at the end, so the first one in the map always ends first.
  private readonly counters = new Map<string, { count: number; endsAt: number }>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** When full, a new subject is not counted. Its count is Infinity, over every limit, until the oldest counter ends. */
  count(key: string): Counter {
    const now = this.now();
    this.removeEnded(now);
    const existing = this.counters.get(key);
    if (existing) return { count: ++existing.count, millisecondsLeft: existing.endsAt - now };
    if (this.counters.size >= MEMORY_CAPACITY) {
      const [oldest] = this.counters.values();
      return { count: Infinity, millisecondsLeft: oldest.endsAt - now };
    }
    this.counters.set(key, { count: 1, endsAt: now + WINDOW_MS });
    return { count: 1, millisecondsLeft: WINDOW_MS };
  }

  private removeEnded(now: number): void {
    for (const [key, { endsAt }] of this.counters) {
      if (endsAt > now) return;
      this.counters.delete(key);
    }
  }
}
