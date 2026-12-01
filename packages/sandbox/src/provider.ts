/**
 * 重い sandbox を用意する口。harness はこの契約だけを知り、Agent Sandbox の SandboxClaim か、
 * テストのための手元の daemon かを知らない。
 */
export interface SandboxProvider {
  /** key ごとに一つの sandbox を取る。同じ key で二度呼べば同じものを返し、止めていれば動かし直す。 */
  claim(key: string, options: ClaimOptions): Promise<SandboxHandle>;
  /** 計算資源を手放し、作業領域のボリュームだけを残す。 */
  pause(key: string): Promise<void>;
  /** sandbox を消す。ボリュームも消えるので、続きは git bundle から戻す。 */
  release(key: string): Promise<void>;
}

export interface ClaimOptions {
  /** SandboxWarmPool の名前。toolchain の種類ごとに用意する。 */
  readonly pool: string;
  /** Pod の label として付ける。NetworkPolicy と後片付けに使う。 */
  readonly labels?: Readonly<Record<string, string>>;
}

export interface SandboxHandle {
  readonly key: string;
  /** 監査の記録に載せる sandbox の名前。Agent Sandbox では SandboxClaim の名前。 */
  readonly claim?: string;
  /** sandbox の中の作業ディレクトリ。 */
  readonly workdir: string;
  /** sandbox の中で sandboxd (pi-env の daemon) を標準入出力につないで起動する command。 */
  daemonCommand(): Promise<readonly string[]>;
}
