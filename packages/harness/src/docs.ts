import { defineDoc, type DocumentReader, type EnvTarget } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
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

/**
 * review の道具が子の review を始める前に読んだ作業ツリーの id。道具の task ごとに持つ。子の review が終わってから読むと、その間に
 * 書き換わった中身も review を経たものとして残る。
 */
export const ReviewTreeDoc = defineDoc<{ trees: Record<string, string> }>({
  kind: "formica.review-tree",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ trees: {} }),
  checkpointWhen: never,
});

/** 会話のツールを軽い sandbox と重い sandbox のどちらで動かすか。provision のツールが heavy に切り替える。 */
/**
 * subagent の子の会話の印。親の会話を持つ。子の会話は依頼の document を持たないので、rig は親から読み、ブラウザは
 * 親と分ける。0 は印の無い会話で、根の会話か subagent でない会話。
 */
/** 一つのツール呼び出しが並べて作った子の会話の、どれかを見分ける名前。review が差分を領域ごとに分けた子に付ける。 */
export const ChildKeyDoc = defineDoc<{ key: string }>({
  kind: "formica.child-key",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ key: "" }),
  checkpointWhen: never,
});

export const SubagentDoc = defineDoc<{ parent: number }>({
  kind: "formica.subagent-child",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ parent: 0 }),
  checkpointWhen: never,
});

export const SandboxDoc = defineDoc<{ mode: "light" | "heavy" }>({
  kind: "formica.sandbox",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ mode: "light" }),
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

/** 依頼に付いてきたデータ。リポジトリ、rig、作業ツリーの bundle のように、モデルに読ませずにツールと hook が使うもの。 */
export const RequestDoc = defineDoc<{ data: Record<string, JsonValue> }>({
  kind: "formica.request",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ data: {} }),
  checkpointWhen: never,
});

/**
 * harness が持つ、この run が始まった commit。最後に通った tag の commit か、依頼の土台。builder が sandbox で自分で commit したり
 * tag を動かしたりしても変わらないので、review の要る変更を、builder の手の届かない基準から数えられる。
 */
export async function startOf(runtime: { readonly conversationId: EnvTarget["conversationId"]; snapshot: DocumentReader["snapshot"] }, context: Context): Promise<string | undefined> {
  const worktree = await runtime.snapshot(WorktreeDoc, runtime.conversationId, context);
  if (worktree !== undefined && worktree.tag !== "" && /^[0-9a-f]{40}$/.test(worktree.sha)) return worktree.sha;
  const base = ((await runtime.snapshot(RequestDoc, runtime.conversationId, context))?.data.base as { sha?: unknown } | undefined)?.sha;
  return typeof base === "string" && /^[0-9a-f]{40}$/.test(base) ? base : undefined;
}
