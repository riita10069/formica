import { defineExtension, defineTool, SubmissionSettled, ToolResultEntry, type ModelRef, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { sh } from "../checks.ts";
import { ChildKeyDoc, ReviewTreeDoc, startOf } from "../docs.ts";
import { runChildren } from "./subagent.ts";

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
 * review を子に分けるときの塊。変わったファイルが少なければ一つの子に全部を見せる。多ければ、上の二階層のディレクトリを一つの領域とし、
 * 大きい領域から軽い塊に入れて、多くて max の塊に分ける。同じ領域のファイルは同じ子が見るので、呼び出しの食い違いを見落としにくい。
 */
export function reviewGroups(files: readonly string[], max = 3, min = 8): string[][] {
  if (files.length < min) return [files.slice()];
  const areas = new Map<string, string[]>();
  for (const file of files) {
    const parts = file.split("/");
    const area = parts.length > 2 ? parts.slice(0, 2).join("/") : parts.length === 2 ? parts[0]! : ".";
    areas.set(area, [...(areas.get(area) ?? []), file]);
  }
  if (areas.size < 2) return [files.slice()];
  const bins: string[][] = Array.from({ length: Math.min(max, areas.size) }, () => []);
  for (const group of [...areas.values()].sort((a, b) => b.length - a.length)) bins.reduce((light, bin) => (bin.length < light.length ? bin : light)).push(...group);
  return bins.filter((bin) => bin.length > 0);
}

interface PreviousReview {
  readonly tree: string;
  readonly start?: string;
  readonly findings: readonly Finding[];
  readonly blocking: number;
}

/** この会話の最後の review の結果。会話の reset より前は見ない。 */
async function previousReview(api: Pick<ToolExecutionApi, "commit" | "conversationId">, context: Context): Promise<PreviousReview | undefined> {
  return api.commit(async (tx) => {
    const { items } = (await tx.scanEntries({ conversationId: api.conversationId, order: "descending" }, 500)) as unknown as { items: readonly { kind?: string }[] };
    for (const entry of items) {
      if (entry.kind === "pi.reset") return undefined;
      if (!ToolResultEntry.is(entry as never)) continue;
      const result = (entry as { model?: { toolName?: string; isError?: boolean; details?: { tree?: unknown; start?: unknown; findings?: unknown; blocking?: unknown } }[] }).model?.[0];
      if (result?.toolName !== "review" || result.isError === true) continue;
      const d = result.details;
      if (typeof d?.tree !== "string") return undefined;
      return {
        tree: d.tree,
        ...(typeof d.start === "string" ? { start: d.start } : {}),
        findings: Array.isArray(d.findings) ? (d.findings as Finding[]) : [],
        blocking: typeof d.blocking === "number" ? d.blocking : 0,
      };
    }
    return undefined;
  }, context);
}

const CHILD_KEY = /^review-(\d+)$/;

/**
 * review の extension。優先度と確信度を付けたレビューを子の会話で行い、judge に渡す前に自分で直させる。
 * 仮置きの実装で済ませる、という Ralph の失敗をここで拾う。Oh My Pi の review を作り直した。
 *
 * slidev-spot の #26 の builder は、一つの run で review を 22 回呼び、その待ちに 44 分を使った。どの review も run の頭からの差分を
 * 全部読み直し、コメントを一行直したあとでも二分かかった。この run で前に review した作業ツリーがあれば、そこからの差分だけを見せ、
 * 前の review の直すべき所見が直ったかを確かめさせる。差分が大きければ、領域ごとの子を並べて同時に review させる。
 */
export function createReviewExtension(options: { readonly model?: ModelRef } = {}) {
  const review = defineTool({
    name: "review",
    description:
      "Review the current working-tree changes in child conversations. Returns prioritized findings to fix before finishing. After the first review in a run, a review looks only at what changed since the previous one and checks that its blocking findings are fixed.",
    parameters: obj({ focus: opt(str()) }),
    replay: "safe",
    execute: async (args, api, context) => {
      // この run が始まった commit から見せる。builder が sandbox で自分で commit した変更も、git diff HEAD には出ない。
      const start = await startOf(api, context).catch(() => undefined);
      const childOptions = {
        instructions: REVIEW_INSTRUCTIONS,
        withoutExtensions: ["formica.subagent", "formica.review", "formica.ralph", "formica.todo", "formica.config"],
        ...(options.model === undefined ? {} : { model: options.model }),
      };
      const focus = args.focus === undefined ? "" : ` Focus on: ${args.focus}.`;
      if (api.wake === undefined) {
        // 子の review を始める前の作業ツリーを残す。review が見たのはこの作業ツリーで、子が走る間に変わった中身は見ていない。
        const before = api.env === undefined ? undefined : await treeFingerprint(api.env, context).catch(() => undefined);
        if (before !== undefined) {
          await api.commit(async (tx) => {
            (await tx.doc(ReviewTreeDoc, api.conversationId)).trees[String(api.taskId)] = before;
          }, context);
        }
        // 同じ run の前の review から、作業ツリーの差分だけを見せる。run の始まりが違う review は、別の run のものなので使わない。
        const previous = before === undefined ? undefined : await previousReview(api, context).catch(() => undefined);
        const since = previous !== undefined && start !== undefined && previous.start === start ? previous : undefined;
        if (since !== undefined && since.tree === before) {
          return {
            output: text(
              [
                "Nothing changed since the last review, so its findings stand.",
                since.blocking === 0 ? "No blocking findings." : `${since.blocking} finding(s) must be fixed before finishing.`,
              ].join("\n"),
            ),
            details: { findings: since.findings as never, blocking: since.blocking, tree: before, ...(start === undefined ? {} : { start }) },
          };
        }
        const from = since?.tree ?? (start === undefined ? "HEAD" : `${start}^{tree}`);
        const listed = api.env === undefined || before === undefined ? "" : (await sh(api.env, `git diff --name-only ${from} ${before}`, context)).output.trim();
        const files = listed === "" ? [] : listed.split("\n");
        const groups = files.length === 0 ? [[]] : reviewGroups(files);
        const earlier = since === undefined ? [] : blocking(since.findings);
        const prompt = (group: readonly string[]) => {
          const scope =
            since !== undefined
              ? `An earlier review in this run already reviewed the working tree as git tree ${since.tree}. Review only what changed since then: run git diff ${since.tree} ${before}, which includes new untracked files, and read the changed parts in full context.` +
                (earlier.length === 0 ? "" : ` Also check that these findings of the earlier review are fixed, and report any that are not: ${earlier.map((f) => `${f.file ?? ""}${f.line === undefined ? "" : `:${f.line}`} ${f.problem}`).join("; ")}.`)
              : `Review the changes${start === undefined ? "" : ` since commit ${start}: run git diff ${start} as well, since commits made in this run are part of the change`}.`;
          const part = groups.length > 1 ? ` Other reviewers cover the other files at the same time; review only these files, reading the rest only to check how they are called: ${group.join(", ")}.` : "";
          return `${scope}${part}${focus}`;
        };
        const started = await runChildren(api, groups.map((group, i) => ({ key: `review-${i}`, prompt: prompt(group) })), childOptions, context);
        if ("sleep" in started) return { sleep: { signals: started.sleep.map((key) => SubmissionSettled.key(key)) } };
        return finish(started.answers);
      }
      // 起きたときは、最初の実行が作った子を名前で数え直す。
      const keys = await api.commit(async (tx) => {
        const found: string[] = [];
        for (const c of (await tx.scanConversations({ ownerTaskId: api.taskId }, 50)).items) {
          const key = (await tx.doc(ChildKeyDoc, c.id)).key;
          if (CHILD_KEY.test(key)) found.push(key);
        }
        return found;
      }, context);
      if (keys.length === 0) return { output: text("The review did not finish: its reviewers are gone"), isError: true };
      const settled = await runChildren(api, keys.map((key) => ({ key, prompt: "" })), childOptions, context);
      if ("sleep" in settled) return { sleep: { signals: settled.sleep.map((key) => SubmissionSettled.key(key)) } };
      return finish(settled.answers);

      async function finish(answers: readonly { readonly key: string; readonly answer?: string; readonly failed?: string }[]) {
        const failed = answers.find((a) => a.failed !== undefined);
        if (failed !== undefined) return { output: text(`The review did not finish: ${failed.failed}`), isError: true };
        const findings = answers.flatMap((a) => parseFindings(a.answer ?? ""));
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
          details: { findings: findings as never, blocking: toFix.length, reviewers: answers.length, ...(tree === undefined ? {} : { tree }), ...(start === undefined ? {} : { start }) },
        };
      }
    },
  });
  return defineExtension({ name: "formica.review", tools: [review] });
}
