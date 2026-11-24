import { openProcess, type Connection } from "@earendil-works/pi-env";

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

/**
 * LSP の JSON-RPC client。LSP サーバーは sandbox の中で pi-env の openProcess で動かし、
 * その標準入出力に Content-Length の枠で話す。harness は sandbox の中のプログラムを動かすだけで、何も sandbox に渡さない。
 */
export class LspClient {
  readonly #write: (bytes: Uint8Array) => void;
  readonly #close: () => void;
  readonly #pending = new Map<number, Pending>();
  readonly #listeners = new Map<string, ((params: unknown) => void)[]>();
  #buffer = new Uint8Array(0);
  #nextId = 1;
  #closed = false;
  readonly exited: Promise<void>;

  private constructor(write: (bytes: Uint8Array) => void, close: () => void, exited: Promise<unknown>) {
    this.#write = write;
    this.#close = close;
    this.exited = exited.then(
      () => this.#fail(new Error("LSP server exited")),
      () => this.#fail(new Error("LSP server failed")),
    );
  }

  static async start(connection: Connection, options: { cwd: string; argv: readonly string[] }): Promise<LspClient> {
    // 起動の直後に届く出力も取りこぼさないよう、client ができるまでの出力は溜めておく。
    const early: Uint8Array[] = [];
    let receive: (bytes: Uint8Array) => void = (bytes) => {
      early.push(bytes);
    };
    const process = await openProcess(connection, {
      cwd: options.cwd,
      argv: [...options.argv],
      onStdout: (bytes: Uint8Array) => receive(bytes),
      onStderr: () => undefined,
    });
    const client = new LspClient(
      (bytes) => process.write(bytes),
      () => process.close(),
      process.exited,
    );
    receive = (bytes) => client.#receive(bytes);
    for (const bytes of early) client.#receive(bytes);
    return client;
  }

  /** テストのために、任意の書き込み先と組み合わせて作る。 */
  static over(write: (bytes: Uint8Array) => void, exited: Promise<unknown>): { client: LspClient; receive: (b: Uint8Array) => void } {
    const client = new LspClient(write, () => undefined, exited);
    return { client, receive: (bytes) => client.#receive(bytes) };
  }

  get closed(): boolean {
    return this.#closed;
  }

  request<T>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("LSP server is not running"));
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`LSP ${method} timed out`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.#send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.#closed) this.#send({ jsonrpc: "2.0", method, params });
  }

  on(method: string, listener: (params: unknown) => void): () => void {
    const list = this.#listeners.get(method) ?? [];
    list.push(listener);
    this.#listeners.set(method, list);
    return () => this.#listeners.set(method, (this.#listeners.get(method) ?? []).filter((l) => l !== listener));
  }

  close(): void {
    this.#fail(new Error("LSP client closed"));
    this.#close();
  }

  #send(message: unknown): void {
    const body = new TextEncoder().encode(JSON.stringify(message));
    const header = new TextEncoder().encode(`Content-Length: ${body.length}\r\n\r\n`);
    const frame = new Uint8Array(header.length + body.length);
    frame.set(header);
    frame.set(body, header.length);
    this.#write(frame);
  }

  #receive(bytes: Uint8Array): void {
    const merged = new Uint8Array(this.#buffer.length + bytes.length);
    merged.set(this.#buffer);
    merged.set(bytes, this.#buffer.length);
    this.#buffer = merged;
    while (true) {
      const text = new TextDecoder().decode(this.#buffer.subarray(0, Math.min(this.#buffer.length, 256)));
      const end = text.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = Number(/Content-Length:\s*(\d+)/i.exec(text.slice(0, end))?.[1]);
      const start = end + 4;
      if (!Number.isFinite(length) || this.#buffer.length < start + length) return;
      const body = new TextDecoder().decode(this.#buffer.subarray(start, start + length));
      this.#buffer = this.#buffer.slice(start + length);
      this.#dispatch(JSON.parse(body) as { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string } });
    }
  }

  #dispatch(message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string } }): void {
    if (message.method !== undefined) {
      // サーバーからの要求には空で答え、待たせない。workspace/configuration などがここに来る。
      if (message.id !== undefined) this.#send({ jsonrpc: "2.0", id: message.id, result: null });
      for (const listener of this.#listeners.get(message.method) ?? []) listener(message.params);
      return;
    }
    if (message.id === undefined) return;
    const pending = this.#pending.get(message.id);
    if (pending === undefined) return;
    this.#pending.delete(message.id);
    if (message.error !== undefined) pending.reject(new Error(message.error.message));
    else pending.resolve(message.result);
  }

  #fail(error: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }
}
