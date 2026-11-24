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
}

export const textOf = (body: Uint8Array | undefined): string | undefined =>
  body === undefined ? undefined : new TextDecoder().decode(body);
