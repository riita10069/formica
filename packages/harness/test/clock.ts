import type { SetTimer } from "@earendil-works/pi-durable";

/** テストのための時計。Harness の now と setTimer に渡し、advance で時を進めて期限の来た timer を呼ぶ。 */
export class FakeClock {
  #now: number;
  readonly #timers = new Set<{ at: number; callback: () => void }>();

  constructor(start: number) {
    this.#now = start;
  }

  readonly now = (): number => this.#now;

  readonly setTimer: SetTimer = (callback, delayMs, options) => {
    // 記憶を手放すだけの timer は、テストの時計では動かさない。
    if (options.background) return undefined;
    const timer = { at: this.#now + delayMs, callback };
    this.#timers.add(timer);
    return () => this.#timers.delete(timer);
  };

  advance(ms: number): void {
    this.#now += ms;
    for (const timer of [...this.#timers]) {
      if (timer.at > this.#now) continue;
      this.#timers.delete(timer);
      timer.callback();
    }
  }
}
