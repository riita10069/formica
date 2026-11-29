import { defineExtension, defineTool, SubmissionSettled, type ModelRef } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { sh } from "../checks.ts";
import { ReviewTreeDoc, startOf } from "../docs.ts";
import { runChild } from "./subagent.ts";

const text = (value: string) => [{ type: "text" as const, text: value }];

export interface Finding {
  readonly priority: "P0" | "P1" | "P2" | "P3";
  readonly confidence: number;
  readonly file?: string;
  readonly line?: number;
  readonly problem: string;
  readonly fix?: string;
}

const REVIEW_INSTRUCTIONS = `You review the current changes in the working tree. Run git status --porcelain and git diff HEAD, then read each modified file in full around the changes, and read every new untracked file in full: git diff does not show them.
Report only issues that meet all of these: provable impact on a specific code path, a discrete fix, clearly unintended, and introduced by this diff rather than already there.
Check that callers of changed functions still match, that no stub or TODO stands in for required behavior, that no test was deleted, skipped or weakened, and that tests cover the changed behavior. Do not edit files or run builds.
Answer with a JSON array only. Each item: {"priority":"P0|P1|P2|P3","confidence":0..1,"file":"...","line":N,"problem":"...","fix":"..."}.
P0 breaks the product, P1 is a bug, P2 should be fixed, P3 is minor. Answer [] when there is nothing to fix.`;

/** 子の会話の答えから所見を取り出す。形の崩れた答えは、直すべき所見が一つあるものとして扱う。 */
export function parseFindings(answer: string): Finding[] {
  const match = /\[[\s\S]*\]/.exec(answer);
  try {
    const parsed = JSON.parse(match?.[0] ?? "") as unknown;
    if (!Array.isArray(parsed)) throw new Error("not an array");
    return parsed
      .filter((item): item is Finding => typeof item === "object" && item !== null && typeof (item as Finding).problem === "string")
      .map((item) => ({ ...item, confidence: Math.max(0, Math.min(1, Number(item.confidence) || 0)) }));
  } catch {
    return [{ priority: "P1", confidence: 1, problem: `The review answer could not be read: ${answer.slice(0, 200)}` }];
  }
}

/** 直すべき所見。P0 と P1 か、確信度の高い P2。 */
export const blocking = (findings: readonly Finding[]): Finding[] =>
  findings.filter((f) => f.priority === "P0" || f.priority === "P1" || (f.priority === "P2" && f.confidence >= 0.8));

/**
 * 作業ツリーの今の中身の tree の id。afterRun が commit するのと同じく、追跡していないファイルも含める。一時の index に積むので、
 * 作業ツリーと本物の index は変えない。ralph は review のときの値と終わりの値を比べ、どの道具で書き換えても review のあとの変更に
 * 気づく。edit と write の道具の名前だけを数えると、bash で書き換えた変更は review を経ずに通る。
 */
export async function treeFingerprint(env: ExecutionEnv, context: Context): Promise<string | undefined> {
  // 本物の index を写すと、その stat の覚えで、同じ大きさで同じ秒に書き換えたファイルを変わっていないとみなす。HEAD の tree を stat の
  // 覚えの無い一時の index に読んでから積むので、中身から取り直し、.gitignore に当たる追跡済みのファイルの変更も afterRun の commit と
  // 同じく入る。HEAD の無いリポジトリでは空の index から積む。
  const result = await sh(env, 'f=$(mktemp) && rm -f "$f" && { GIT_INDEX_FILE="$f" git read-tree HEAD 2>/dev/null || true; } && GIT_INDEX_FILE="$f" git add -A >/dev/null 2>&1 && GIT_INDEX_FILE="$f" git write-tree; s=$?; rm -f "$f"; exit $s', context);
  const id = result.output.trim();
  return result.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(id) ? id : undefined;
}

/**
 * review の extension。優先度と確信度を付けたレビューを子の会話で行い、judge に渡す前に自分で直させる。
 * 仮置きの実装で済ませる、という Ralph の失敗をここで拾う。Oh My Pi の review を作り直した。
 */
export function createReviewExtension(options: { readonly model?: ModelRef } = {}) {
  const review = defineTool({
    name: "review",
    description: "Review the current working-tree changes in a child conversation. Returns prioritized findings to fix before finishing.",
    parameters: obj({ focus: opt(str()) }),
    replay: "safe",
    execute: async (args, api, context) => {
      // この run が始まった commit から見せる。builder が sandbox で自分で commit した変更も、git diff HEAD には出ない。
      const start = await startOf(api, context).catch(() => undefined);
      // 子の review を始める前の作業ツリーを残す。review が見たのはこの作業ツリーで、子が走る間に変わった中身は見ていない。
      if (api.wake === undefined && api.env !== undefined) {
        const before = await treeFingerprint(api.env, context).catch(() => undefined);
        if (before !== undefined) {
          await api.commit(async (tx) => {
            (await tx.doc(ReviewTreeDoc, api.conversationId)).trees[String(api.taskId)] = before;
          }, context);
        }
      }
      const result = await runChild(
        api,
        `Review the changes${start === undefined ? "" : ` since commit ${start}: run git diff ${start} as well, since commits made in this run are part of the change`}${args.focus === undefined ? "" : `, with a focus on: ${args.focus}`}.`,
        {
          instructions: REVIEW_INSTRUCTIONS,
          withoutExtensions: ["formica.subagent", "formica.review", "formica.ralph", "formica.todo", "formica.config"],
          ...(options.model === undefined ? {} : { model: options.model }),
        },
        context,
      );
      if (result.sleep === true) return { sleep: { signals: [SubmissionSettled.key("answered")] } };
      if (result.failed !== undefined) return { output: text(`The review did not finish: ${result.failed}`), isError: true };
      const findings = parseFindings(result.answer ?? "");
      // 見た作業ツリーを残す。ralph はこれと終わりの作業ツリーを比べる。子が走る間に作業ツリーが変わっていれば、そのことも返す。
      const tree = (await api.snapshot(ReviewTreeDoc, api.conversationId, context))?.trees[String(api.taskId)];
      const after = tree === undefined || api.env === undefined ? undefined : await treeFingerprint(api.env, context).catch(() => undefined);
      const moved = tree !== undefined && after !== undefined && after !== tree;
      const toFix = blocking(findings);
      const lines = findings.map(
        (f) => `${f.priority} (${f.confidence.toFixed(2)}) ${f.file ?? ""}${f.line === undefined ? "" : `:${f.line}`} ${f.problem}${f.fix === undefined ? "" : ` -> ${f.fix}`}`,
      );
      return {
        output: text(
          [
            toFix.length === 0 ? "No blocking findings." : `${toFix.length} finding(s) must be fixed before finishing.`,
            ...lines,
            // 直さなくてよい指摘を直すと、作業ツリーが変わってもう一度 review が要る。slidev-spot の #2 の builder は、そのたびに
            // 出る小さな指摘を直し続け、一つの件に一時間を使った。直すかどうかを、もう一度の review の手間と比べて決めさせる。
            ...(toFix.length === 0 && findings.length > 0
              ? ["None of these must be fixed. You can finish now. Any change after this review needs another review, so fix one only if it is worth another round."]
              : []),
            ...(moved ? ["Files changed while the review ran, so the review did not see them; call review again once nothing else writes to the working tree."] : []),
          ].join("\n"),
        ),
        details: { findings: findings as never, blocking: toFix.length, ...(tree === undefined ? {} : { tree }) },
      };
    },
  });
  return defineExtension({ name: "formica.review", tools: [review] });
}
