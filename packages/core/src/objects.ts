/**
 * オブジェクトストア。イベントの本文、作業ツリーの git bundle、固定層、holdout の scenario を置く。
 * いまの実装は S3 の API で、S3 互換のストレージ、ローカルのディレクトリ、メモリに差し替えられる。
 */
export interface ObjectStore {
  get(key: string): Promise<Uint8Array | undefined>;
  put(key: string, body: Uint8Array | string): Promise<void>;
  /**
   * キーが無いときだけ書く。holdout への追記に使い、QA が既存の scenario を上書きできないようにする。
   * 書けたら true、既にあれば false。
   */
  putIfAbsent(key: string, body: Uint8Array | string): Promise<boolean>;
  list(prefix: string): Promise<readonly string[]>;
  /** キーを消す。消すのは評価の一回が終わったあとの後片付けだけで、holdout の置き場はこれを持たない。 */
  remove?(key: string): Promise<void>;
}

export const textOf = (body: Uint8Array | undefined): string | undefined =>
  body === undefined ? undefined : new TextDecoder().decode(body);

/**
 * 別の置き場の中の、決まった前置きの下だけを見せる置き場。評価の一回ごとの holdout や作業ツリーを、本番の置き場と混ぜずに
 * 同じ bucket に置くのに使う。キーに .. や先頭の / があれば拒み、前置きの外には出さない。
 */
export class PrefixedObjectStore implements ObjectStore {
  readonly #inner: ObjectStore;
  readonly #prefix: string;

  constructor(inner: ObjectStore, prefix: string) {
    if (prefix !== "" && !prefix.endsWith("/")) throw new Error(`The prefix ${prefix} must end with /`);
    this.#inner = inner;
    this.#prefix = prefix;
  }

  #key(key: string): string {
    if (key.startsWith("/") || key.split("/").includes("..")) throw new Error(`Refusing the key ${key}`);
    return `${this.#prefix}${key}`;
  }

  get(key: string): Promise<Uint8Array | undefined> {
    return this.#inner.get(this.#key(key));
  }

  put(key: string, body: Uint8Array | string): Promise<void> {
    return this.#inner.put(this.#key(key), body);
  }

  putIfAbsent(key: string, body: Uint8Array | string): Promise<boolean> {
    return this.#inner.putIfAbsent(this.#key(key), body);
  }

  async remove(key: string): Promise<void> {
    if (this.#inner.remove === undefined) throw new Error("The store cannot remove keys");
    await this.#inner.remove(this.#key(key));
  }

  async list(prefix: string): Promise<readonly string[]> {
    return (await this.#inner.list(this.#key(prefix))).map((key) => key.slice(this.#prefix.length));
  }
}
