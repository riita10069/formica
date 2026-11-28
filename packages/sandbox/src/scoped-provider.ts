import type { ClaimOptions, SandboxHandle, SandboxProvider } from "./provider.ts";

/**
 * 一回の評価だけの sandbox を取る provider。評価の中の session の名前は評価をまたいで同じになるので、key の前に評価の一回の
 * 名前を付け、別の評価と同じ Sandbox を分け合わないようにする。取った sandbox は覚えておき、評価の終わりにすべて消す。
 * 残すと、評価される側の製品が残したものを次の評価が拾い、sandbox の node も 0 まで縮まない。
 */
export class ScopedSandboxProvider implements SandboxProvider {
  readonly #inner: SandboxProvider;
  readonly #scope: string;
  readonly #claimed = new Set<string>();

  constructor(inner: SandboxProvider, scope: string) {
    this.#inner = inner;
    this.#scope = scope;
  }

  claim(key: string, options: ClaimOptions): Promise<SandboxHandle> {
    const scoped = `${this.#scope}/${key}`;
    this.#claimed.add(scoped);
    return this.#inner.claim(scoped, { ...options, labels: { ...options.labels, "formica.dev/evaluation": this.#scope } });
  }

  pause(key: string): Promise<void> {
    return this.#inner.pause(`${this.#scope}/${key}`);
  }

  async release(key: string): Promise<void> {
    const scoped = `${this.#scope}/${key}`;
    await this.#inner.release(scoped);
    this.#claimed.delete(scoped);
  }

  /** この評価で取った sandbox をすべて消す。一つが失敗しても残りは消し、最後にまとめて投げる。 */
  async releaseAll(): Promise<void> {
    const errors: unknown[] = [];
    for (const key of [...this.#claimed]) {
      try {
        await this.#inner.release(key);
        this.#claimed.delete(key);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "some evaluation sandboxes could not be released");
  }
}
