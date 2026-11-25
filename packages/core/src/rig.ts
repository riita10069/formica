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
  /** Ralph の onYield と afterRun が流す確かめ。テストと型検査など。 */
  readonly checks: readonly { readonly name: string; readonly command: string }[];
  /** 製品と twin を起動する command。judge が観察する前に流す。 */
  readonly launch?: { readonly command: string; readonly ready?: string; readonly timeoutSeconds?: number };
  /** judge が製品を観察するための道具。 */
  readonly probes: readonly Probe[];
  /**
   * 動作確認の手順。builder は製品を起動して、この手順がすべて通るまで仕上げてから PR を出す。judge も、壊れていないかの最終確認で
   * 同じ手順を流す。holdout の scenario と違い builder に見える。固定層にあるので、builder も Outer Loop も手順を減らせない。
   */
  readonly playbook?: readonly PlaybookStep[];
}

export interface PlaybookStep {
  readonly name: string;
  /** 流す probe の名前。 */
  readonly probe: string;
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
  for (const step of rig.playbook ?? []) {
    if (!(rig.probes as readonly Probe[]).some((p) => p.name === step.probe)) throw new Error(`the playbook step ${step.name} names an unknown probe ${step.probe}`);
  }
  return rig as RigManifest;
}
