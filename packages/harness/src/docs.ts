import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";

const never = () => false;

/** mailbox の指示のうち、この session が処理し終えたもの。Pod が ack の前に落ちても二度処理しない。 */
export const MailboxDoc = defineDoc<{ processed: Record<string, number> }>({
  kind: "formica.mailbox",
  version: 1,
  scope: "session",
  initial: () => ({ processed: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
});

/** 会話のツールを軽い sandbox と重い sandbox のどちらで動かすか。provision のツールが heavy に切り替える。 */
export const SandboxDoc = defineDoc<{ mode: "light" | "heavy"; pool: string }>({
  kind: "formica.sandbox",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ mode: "light", pool: "default" }),
  checkpointWhen: never,
});

/** 作業ツリーの git bundle の場所。EBS が消えたあとでも、新しい sandbox にここから戻す。 */
export const WorktreeDoc = defineDoc<{ sha: string; bundleKey: string; tag: string; workdir: string }>({
  kind: "formica.worktree",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ sha: "", bundleKey: "", tag: "", workdir: "" }),
  checkpointWhen: never,
});

/**
 * 一回の依頼の結果。ツールが書き、依頼への返事にそのまま載る。返事は signal の値として相手の task の記録に入るので、
 * 大きなものはオブジェクトストアに置いてキーだけを書く。
 */
export const ResultDoc = defineDoc<{ value: Record<string, JsonValue> }>({
  kind: "formica.result",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ value: {} }),
  checkpointWhen: never,
});

/** リポジトリごとに学んだこと。次の run で呼び出す。Aurora の document に置く。 */
export const MemoryDoc = defineDocFamily<{ notes: { text: string; at: number }[] }, string>({
  kind: "formica.memory",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ notes: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});
