import { defineExtension, defineTool, SubmissionSettled, type ModelRef } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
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

const REVIEW_INSTRUCTIONS = `You review the current changes in the working tree (use git diff and read).
Report only real problems: bugs, unfinished placeholder code, missing tests, broken builds, security issues.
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
      const result = await runChild(
        api,
        `Review the changes${args.focus === undefined ? "" : ` with a focus on: ${args.focus}`}.`,
        {
          instructions: REVIEW_INSTRUCTIONS,
          withoutExtensions: ["formica.subagent", "formica.review", "formica.ralph"],
          ...(options.model === undefined ? {} : { model: options.model }),
        },
        context,
      );
      if (result.sleep === true) return { sleep: { signals: [SubmissionSettled.key("answered")] } };
      if (result.failed !== undefined) return { output: text(`The review did not finish: ${result.failed}`), isError: true };
      const findings = parseFindings(result.answer ?? "");
      const toFix = blocking(findings);
      const lines = findings.map(
        (f) => `${f.priority} (${f.confidence.toFixed(2)}) ${f.file ?? ""}${f.line === undefined ? "" : `:${f.line}`} ${f.problem}${f.fix === undefined ? "" : ` -> ${f.fix}`}`,
      );
      return {
        output: text(
          [toFix.length === 0 ? "No blocking findings." : `${toFix.length} finding(s) must be fixed before finishing.`, ...lines].join("\n"),
        ),
        details: { findings: findings as never, blocking: toFix.length },
      };
    },
  });
  return defineExtension({ name: "formica.review", tools: [review] });
}
