/**
 * rig。製品ごとに後から注入する部分で、固定層に属する。formica の本体は rig の中身を知らないので、
 * 作るソフトウェアの種類に依存しない。builder や Outer Loop が書き換えられると judge に見えるものを都合よく減らせるので、
 * どのループからも書けない場所から読む。
 */
export interface RigManifest {
  readonly name: string;
  /** toolchain の入った SandboxWarmPool の名前。 */
  readonly pool: string;
  /** 新しい sandbox で一度だけ流す、toolchain と依存を入れる command。 */
  readonly setup: readonly string[];
  /** Ralph の onYield と afterRun が流す確かめ。テストと型検査など。timeoutSeconds を書かなければ六百秒で止める。 */
  readonly checks: readonly { readonly name: string; readonly command: string; readonly timeoutSeconds?: number }[];
  /**
   * 製品と、製品が頼る周りの部品に渡す環境変数。秘密は置かない。sandbox には秘密を入れないので、DB のパスワードのような値も、sandbox の
   * 中でだけ使う使い捨ての値にする。
   */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * 製品より先に sandbox の中で起動する周りの部品。DB、queue、外部サービスの twin など。製品を本物と同じ形でつないで、端から端まで
   * 動かすために置く。順に起動し、それぞれの ready が通るまで待つ。
   */
  readonly services?: readonly Launch[];
  /** 製品を起動する command。builder と judge が動作確認の前に流し、コードが変わっていれば起動し直す。 */
  readonly launch?: Launch;
  /** judge が製品を観察するための道具。 */
  readonly probes: readonly Probe[];
  /**
   * 動作確認の手順。builder は製品を起動して、この手順がすべて通るまで仕上げてから PR を出す。judge も、壊れていないかの最終確認で
   * 同じ手順を流す。holdout の scenario と違い builder に見える。固定層にあるので、builder も Outer Loop も手順を減らせない。
   */
  readonly playbook?: readonly PlaybookStep[];
}

/** sandbox の中で動かし続ける process。ready は通れば 0 で終わる command。 */
export interface Launch {
  readonly name?: string;
  readonly command: string;
  readonly ready?: string;
  readonly timeoutSeconds?: number;
}

export interface PlaybookStep {
  readonly name: string;
  /** 流す probe の名前。 */
  readonly probe: string;
  /** exec の probe では {0}、{1} に入る値。http の probe では [path, method, body] で、method の既定は GET。 */
  readonly args?: readonly string[];
  readonly expect: { readonly exitCode?: number; readonly status?: number; readonly contains?: string };
}

export type Probe =
  | {
      readonly name: string;
      readonly kind: "exec";
      /** {0}、{1} が scenario の step から取った値に置き換わる。値は shell の引用をして渡す。 */
      readonly command: string;
    }
  | { readonly name: string; readonly kind: "http"; readonly baseUrl: string };

export function parseRigManifest(value: unknown): RigManifest {
  const rig = value as Partial<RigManifest>;
  if (typeof rig.name !== "string" || typeof rig.pool !== "string") throw new Error("rig needs a name and a pool");
  if (!Array.isArray(rig.setup) || !Array.isArray(rig.checks) || !Array.isArray(rig.probes)) {
    throw new Error("rig needs setup, checks and probes");
  }
  for (const check of rig.checks as readonly RigManifest["checks"][number][]) {
    const t = check.timeoutSeconds;
    if (t !== undefined && !(Number.isInteger(t) && t > 0 && t <= 3600)) throw new Error(`rig check ${check.name} needs a timeoutSeconds from 1 to 3600`);
  }
  for (const [i, service] of (rig.services ?? []).entries()) {
    if (typeof service.command !== "string" || service.command === "") throw new Error(`rig service ${i} needs a command`);
    if (service.name !== undefined && !/^[a-z][a-z0-9_-]*$/.test(service.name)) throw new Error(`rig service ${i} has a bad name`);
  }
  for (const key of Object.keys(rig.env ?? {})) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error(`rig env ${key} is not an environment variable name`);
  }
  for (const step of rig.playbook ?? []) {
    if (!(rig.probes as readonly Probe[]).some((p) => p.name === step.probe)) throw new Error(`the playbook step ${step.name} names an unknown probe ${step.probe}`);
  }
  return rig as RigManifest;
}
