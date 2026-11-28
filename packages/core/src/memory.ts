import type { Bus, Delivery } from "./bus.ts";
import type { FormicaEvent } from "./events.ts";
import type { ObjectStore } from "./objects.ts";

/** テストと Harness Improvement Loop の再生で使う、メモリの上のオブジェクトストア。 */
export class MemoryObjectStore implements ObjectStore {
  readonly #objects = new Map<string, Uint8Array>();

  get(key: string): Promise<Uint8Array | undefined> {
    return Promise.resolve(this.#objects.get(key));
  }

  put(key: string, body: Uint8Array | string): Promise<void> {
    this.#objects.set(key, typeof body === "string" ? new TextEncoder().encode(body) : body);
    return Promise.resolve();
  }

  async putIfAbsent(key: string, body: Uint8Array | string): Promise<boolean> {
    if (this.#objects.has(key)) return false;
    await this.put(key, body);
    return true;
  }

  list(prefix: string): Promise<readonly string[]> {
    return Promise.resolve([...this.#objects.keys()].filter((key) => key.startsWith(prefix)).sort());
  }

  remove(key: string): Promise<void> {
    this.#objects.delete(key);
    return Promise.resolve();
  }
}

/** テストのための bus。ack されなかったものは retry で列に戻り、archive にはすべてが残る。 */
export class MemoryBus implements Bus {
  readonly #queue: FormicaEvent[] = [];
  readonly #archive: FormicaEvent[] = [];
  readonly #waiters: (() => void)[] = [];
  #closed = false;

  publish(event: FormicaEvent): Promise<void> {
    this.#archive.push(event);
    this.#queue.push(event);
    for (const wake of this.#waiters.splice(0)) wake();
    return Promise.resolve();
  }

  async receive(max: number, waitMs: number): Promise<readonly Delivery[]> {
    if (this.#queue.length === 0 && !this.#closed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        this.#waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.#queue.splice(0, max).map((event) => ({
      event,
      ack: () => Promise.resolve(),
      retry: () => {
        this.#queue.push(event);
        return Promise.resolve();
      },
    }));
  }

  async *replay(range: { readonly from: string; readonly to: string }): AsyncIterable<FormicaEvent> {
    const events = this.#archive
      .filter((event) => event.occurredAt >= range.from && event.occurredAt <= range.to)
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    for (const event of events) yield await Promise.resolve(event);
  }

  close(): Promise<void> {
    this.#closed = true;
    for (const wake of this.#waiters.splice(0)) wake();
    return Promise.resolve();
  }
}
