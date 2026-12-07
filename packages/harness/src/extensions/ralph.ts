import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  GenerationTask,
  hook,
  hookTask,
  LiveDoc,
  ToolResultEntry,
  type TaskRuntime,
  type YieldDecision,
} from "@earendil-works/pi-durable";
import { parseRigManifest, type FixedLayerRules, type ObjectStore, type RigManifest } from "@formica/core";
import { obj, oneOf, opt } from "@earendil-works/pi-schema";
import { snapshotWorktree } from "@formica/sandbox";
import { createHash } from "node:crypto";
import { sh, tail } from "../checks.ts";
import { applicableRig, runPlaybook, runRigChecks, verifyRig } from "../rig-run.ts";
import { chartersLeft, describeCharter, exploredSinceEdit } from "./browser.ts";
import { closeRecordingBrowsers, collectEvidence, resetRecordings } from "../evidence.ts";
import { answerText } from "../remote.ts";
import { treeFingerprint } from "./review.ts";
import { RequestDoc, ResultDoc, startOf, WorktreeDoc } from "../docs.ts";
import { conversationCost } from "../usage.ts";
import { scanLockfiles, trailerArgs, type LockfileHash, type Provenance } from "../provenance.ts";

/**
 * Ralph の数え。continues は今の run で onYield が戻した回数、tags はこれまでに打った tag の数。signature は最後に戻したときの
 * 失敗の形で、repeats はそれが続いた回数。
 */
/**
 * run は、数えを持つ run の最初の entry の id。afterRun を経ずに終わった run の数えを次の run に持ち越さないよう、onYield は違う
 * run を見たら数えを初めからにする。turn の上限で落ちた run には afterRun が流れない。open は、その run がまだ afterRun で
 * commit も巻き戻しもされていないこと。新しい run が open のままの run を見つけたら、作業ツリーを最後に通った commit に戻す。
 *
 * seen は、最後の onYield が rig の確かめを流す前に読んだ、builder の残した作業ツリーの id。onYield が builder を戻さなければ run は
 * そのまま終わるので、afterRun はこの id を builder の最後の作業ツリーとして読む。onYield の確かめと、そこで起動した製品があとから
 * 作業ツリーに書いても、builder の変更と取り違えない。
 */
/**
 * 通した commit の証拠を集め、置き場の鍵を返す。charter の記録と playbook の手順が撮ったスクショ、録った動画、log、確かめの出力。
 * charter の記録は今の作業ツリーで残したものだけを使う。subagent の子が残した記録も、子の道具の結果から読む。
 */
async function gatherEvidence(
  runtime: Pick<TaskRuntime<unknown, unknown, unknown, object>, "entries">,
  env: ExecutionEnv,
  objects: ObjectStore,
  input: {
    prefix: string;
    sha: string;
    rig: Pick<RigManifest, "env">;
    verified: { screenshots: readonly { step: string; path: string }[]; outputs: readonly { name: string; result: { output: string } }[] };
    now?: string;
    provenance?: Provenance;
    lockfiles?: readonly LockfileHash[];
  },
  context: Context,
): Promise<string> {
  const explored = await exploredSinceEdit(runtime, context, input.now);
  await closeRecordingBrowsers(env, context);
  const screenshots = [
    ...[...explored].flatMap(([charter, record]) => record.screenshots.map((path, i) => ({ label: `charter ${charter}${record.screenshots.length > 1 ? ` ${i + 1}` : ""}`, path }))),
    ...input.verified.screenshots.map((s) => ({ label: `playbook ${s.step}`, path: s.path })),
  ];
  const checks = input.verified.outputs.map((c) => ({ name: c.name, output: c.result.output }));
  const { key } = await collectEvidence(
    env,
    objects,
    {
      prefix: input.prefix,
      sha: input.sha,
      rig: input.rig,
      screenshots,
      checks,
      ...(input.provenance === undefined ? {} : { provenance: input.provenance }),
      ...(input.lockfiles === undefined ? {} : { lockfiles: input.lockfiles }),
    },
    context,
  );
  return key;
}

/**
 * run の終わりに builder が書いた答えの文章。PR の本文に、一件ごとに何をしたかとして載せる。builder の sandbox の出力を書き写して
 * いることがあるので、載せる側が引用にする。
 */
async function runSummary(runtime: Pick<TaskRuntime<unknown, unknown, unknown, object>, "entries">, context: Context): Promise<string | undefined> {
  const { items } = await runtime.entries({ order: "descending" }, 200, undefined, context);
  for (const entry of items) {
    if (entry.kind === "pi.reset") break;
    const text = answerText(entry)?.trim();
    if (text !== undefined && text !== "") return text.length > 1500 ? `${text.slice(0, 1500)}…` : text;
  }
  return undefined;
}

export const RalphDoc = defineDoc<{ continues: number; tags: number; signature?: string; repeats?: number; seen?: string; run?: number; open?: boolean; interrupted?: boolean }>({
  kind: "formica.ralph",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ continues: 0, tags: 0 }),
  checkpointWhen: () => false,
});

export interface RalphOptions {
  readonly objects: ObjectStore;
  readonly sessionId: string;
  /** 一つの run で onYield が戻す上限。止める条件をモデルに決めさせないが、無限にも回さない。 */
  readonly maxContinues: number;
  /** 固定層の規則。denylist の packages を lockfile が固定していれば、確かめを落として commit しない。 */
  readonly rules?: () => FixedLayerRules;
  /**
   * commit の trailer と証拠に残す来歴。pool は rig の sandbox の雛形の名前で、そのイメージを残す。Issue は作業の依頼から
   * Ralph が足す。
   */
  readonly provenance?: (pool: string) => Omit<Provenance, "issue">;
}

/** 作業の依頼が名指した Issue。owner/repo#番号 の形にする。 */
export function requestIssue(request: Record<string, unknown>): string | undefined {
  const repo = request.repo;
  const issue = request.issue;
  if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo) || typeof issue !== "number" || !Number.isInteger(issue) || issue < 1) return undefined;
  return `${repo}#${issue}`;
}

/** 同じ形の失敗がこの回数続いたら、直せていないと見て戻すのをやめる。Fabro の失敗の signature の回路遮断と同じ 3 回。 */
export const SAME_FAILURE_LIMIT = 3;

const normalize = (text: string) =>
  text
    .replace(/\b[0-9a-f]{7,}\b/gi, "<hex>")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();

/** 出力の中の、落ちた理由を書いた行。テストの道具がどれでも出す語で拾う。 */
const ERROR_LINE = /\b(?:fail(?:ed|ure|s)?|error|errors|assert\w*|panic\w*|exception|expected|not ok|cannot|undefined)\b|[✗×✘]/i;

/**
 * 失敗の文から、毎回変わる数字や hash や時刻を落とした形。同じ原因で落ち続けているかを、細かな出力の違いに惑わされずに見分ける。
 * Fabro の failure signature に倣い、16 進の並びと数字を置き換え、空白をまとめる。
 *
 * 一つの失敗は、一行目と、残りの出力のうち落ちた理由を書いた行で表す。出力の末尾を決まった字数で切り出したものや、文の頭を
 * 決まった字数で切ったものを使うと、所要時間の表示で出力が一字伸びただけで窓がずれて形が変わり、落ちた行が字数の外に出て
 * 別の失敗が同じ形になる。理由の行が無い出力は、最後の三行で表す。長さを抑えるため、形は hash にして残す。
 */
export function failureSignature(failures: readonly string[]): string {
  const shapes = failures.map((failure) => {
    const [head = "", ...rest] = failure.split(/\r?\n/);
    const lines = rest.map(normalize).filter((line) => line !== "");
    const errors = [...new Set(lines.filter((line) => ERROR_LINE.test(line)))];
    return [normalize(head), ...(errors.length > 0 ? errors : lines.slice(-3))].join("\n");
  });
  return createHash("sha256").update(shapes.join("\n\n")).digest("hex");
}

/** sandbox が命令を流せるかを確かめ、流せなければその理由を返す。sh は命令を流せなかったとき終了コード -1 を返す。 */
export async function sandboxFault(env: Parameters<typeof sh>[0], context: Context): Promise<string | undefined> {
  const probe = await sh(env, "true", context, undefined, 30);
  return probe.exitCode === -1 ? tail(probe.output, 600) : undefined;
}

/** 基盤の故障で止まった run の続きを始めるときに builder に伝える文。 */
export const INTERRUPTED_NOTE =
  "The last run was interrupted by an infrastructure fault; your uncommitted changes from it are still in the working tree. Check them with git status and continue.";

/**
 * sandbox が命令を流せずに run を終える。作業ツリーは同じ sandbox の volume に残っているので、次の run の始めに最後に通った commit へ
 * 戻さないよう、interrupted の印を残す。戻すと、formica の deploy で sandbox との接続が切れただけで、一時間の作業を捨てていた。
 */
async function failInfra(runtime: AnyRuntime, reason: string, cost: number, context: Context): Promise<void> {
  await runtime.commit(async (tx) => {
    (await tx.doc(ResultDoc, runtime.conversationId)).value = { status: "failed", infra: true, reason: `the sandbox could not run commands: ${reason}`, cost };
    (await tx.doc(RalphDoc, runtime.conversationId)).interrupted = true;
    return { status: "terminal", outcome: { status: "completed", result: null } };
  }, context);
}

const GIT = ["git", "-c", "user.name=formica", "-c", "user.email=formica@users.noreply.invalid"].join(" ");

const withIssue = (issue: string | undefined) => (issue === undefined ? {} : { issue });

type AnyRuntime = TaskRuntime<unknown, unknown, unknown, object>;

async function rigOf(runtime: AnyRuntime, context: Context) {
  const data = (await runtime.snapshot(RequestDoc, runtime.conversationId, context))?.data ?? {};
  return data.rig === undefined ? undefined : parseRigManifest(data.rig);
}

/**
 * charter を作業の門にするか。charter は利用者の道のりを端から端まで歩くので、plan の途中の件では、後の件で作る画面に届かず通らない。
 * slidev-spot の #6 は、共有の操作の画面 (項目 6) で share-link を求められ、客の画面 (項目 7) が無いので落ちた。builder は plan の
 * 途中の件に final: false を付けて頼む。そのときは歩いて記録するように勧めるだけで、通らなくても止めない。最後の件と、final を
 * 付けない頼みでは、これまでどおり門にする。
 */
/**
 * charter と playbook の touches を比べる起点。plan の最後の件では、plan を始めた commit から比べ、PR の変更すべてで歩く charter を決める。
 * 件の起点から比べると、最後の件が画面に触らないだけで、PR が画面を変えていても charter を飛ばしていた (#47、#38)。
 */
async function touchedFrom(runtime: AnyRuntime, context: Context): Promise<string | undefined> {
  const data = (await runtime.snapshot(RequestDoc, runtime.conversationId, context))?.data ?? {};
  const planBase = data.final === true && typeof data.planBase === "string" && /^[0-9a-f]{40}$/.test(data.planBase) ? data.planBase : undefined;
  return planBase ?? (await startOf(runtime, context));
}

async function chartersGate(runtime: AnyRuntime, context: Context): Promise<boolean> {
  const data = (await runtime.snapshot(RequestDoc, runtime.conversationId, context))?.data ?? {};
  return data.final !== false;
}

/**
 * 終わる前に review で直すことが残っているか。残っていれば、builder に返す理由を返す。
 *
 * 最後の review が見た作業ツリーと今の作業ツリーを比べ、違えば review のあとに書き換えたとみなす。review が無ければ、最後の commit
 * と比べる。作業ツリーが同じでも、最後の review が直すべき所見を返していれば、直していないので戻す。作業ツリーを読めないときだけ、
 * edit と write の道具の呼び出しで判断する。
 */
/** 作業ツリーを harness が記録した最後に通った commit に戻す。戻した commit を返す。記録が無ければ戻さない。 */
/**
 * 書きかけの変更を残す置き場。作業ツリーを戻す前に、確かめていない変更をここに patch で置く。.git の下なので commit には入らない。
 * 戻すだけだと、Pod の入れ替わりで止まった run の書きかけが消え、builder は同じ件を一から書き直した (formica#12)。
 */
export const UNFINISHED_PATCH = ".git/formica-unfinished.patch";

async function resetToStart(runtime: AnyRuntime, env: ExecutionEnv, context: Context): Promise<string | undefined> {
  const target = await startOf(runtime, context);
  if (target === undefined) return undefined;
  // 戻す前に、書きかけの変更 (新しいファイルも含む) を patch に残す。残せなくても戻す。
  await sh(env, `git add -A >/dev/null 2>&1 && git diff --cached --binary ${target} > ${UNFINISHED_PATCH}.tmp && if [ -s ${UNFINISHED_PATCH}.tmp ]; then mv ${UNFINISHED_PATCH}.tmp ${UNFINISHED_PATCH}; else rm -f ${UNFINISHED_PATCH}.tmp ${UNFINISHED_PATCH}; fi`, context).catch(() => undefined);
  const done = await sh(env, `git reset -q --hard ${target} && git clean -qfd`, context);
  if (done.exitCode !== 0) throw new Error(`could not reset the worktree to ${target}: ${tail(done.output, 500)}`);
  return target;
}

/** 戻したことを builder に伝える一文。書きかけを残せていれば、その置き場と戻し方を添える。 */
async function resetNote(env: ExecutionEnv | undefined, context: Context): Promise<string> {
  if (env === undefined) return "";
  const kept = await sh(env, `test -s ${UNFINISHED_PATCH} && echo kept`, context).catch(() => undefined);
  return kept?.output.includes("kept") === true
    ? ` The unfinished changes were kept as ${UNFINISHED_PATCH}. Read it; if the changes are still right, apply them with \`git apply --3way ${UNFINISHED_PATCH}\` and continue from there, then delete the file.`
    : "";
}

/**
 * 作業ツリーの今の id と、この run が始まった commit の tree の id。rig の確かめを流す前に取り、harness が流した確かめの書き込みを
 * builder の変更と取り違えない。始まりの commit を知らなければ HEAD と比べる。
 */
/**
 * この run で変えたファイル。始まりの commit と今の作業ツリーの tree を比べる。playbook の手順と charter は、touches が当たる
 * ものだけを流して求める。画面に触れない項目のたびに全部の charter を歩くと、slidev-spot では一つの Issue に一時間を使った。
 * 比べられなければ undefined を返し、全部を流す。
 */
async function changedFiles(env: ExecutionEnv, start: string | undefined, now: string | undefined, context: Context): Promise<string[] | undefined> {
  if (start === undefined || now === undefined) return undefined;
  const diff = await sh(env, `git diff --name-only ${start} ${now}`, context);
  return diff.exitCode === 0 ? diff.output.split("\n").map((l) => l.trim()).filter((l) => l !== "") : undefined;
}

async function treeState(env: ExecutionEnv | undefined, context: Context, start?: string): Promise<{ readonly now?: string; readonly head?: string }> {
  const now = env === undefined ? undefined : await treeFingerprint(env, context).catch(() => undefined);
  if (env === undefined || now === undefined) return {};
  return { now, head: (await sh(env, `git rev-parse ${start ?? "HEAD"}^{tree}`, context)).output.trim() };
}

async function reviewPending(runtime: AnyRuntime, env: ExecutionEnv | undefined, state: { readonly now?: string; readonly head?: string }, context: Context): Promise<string | undefined> {
  const { items } = await runtime.entries({ order: "descending" }, 500, undefined, context);
  let last: { blocking: number; tree?: string } | undefined;
  let editedByTools = false;
  for (const entry of items) {
    if (entry.kind === "pi.reset") break;
    if (!ToolResultEntry.is(entry)) continue;
    const result = entry.model?.[0] as { toolName?: string; isError?: boolean; details?: { blocking?: number; tree?: string } } | undefined;
    if (result?.toolName === "review" && result.isError !== true) {
      last = { blocking: result.details?.blocking ?? 0, ...(result.details?.tree === undefined ? {} : { tree: result.details.tree }) };
      break;
    }
    if (result?.toolName === "edit" || result?.toolName === "write") editedByTools = true;
  }
  const { now, head } = state;
  // review が作業ツリーを残せなかったときも、道具の呼び出しで判断する。最後の commit と比べると、review のあとも直せない差として残る。
  const edited = now === undefined || (last !== undefined && last.tree === undefined) ? editedByTools : last?.tree !== undefined ? now !== last.tree : now !== head;
  if (edited) {
    // 何が変わったかを示す。確かめや製品が書くファイルなら、builder は .gitignore に足して終われる。
    const from = last?.tree ?? head;
    const names = env === undefined || now === undefined || from === undefined || from === "" ? "" : (await sh(env, `git diff --name-only ${from} ${now} | head -20`, context)).output.trim();
    const listed = names === "" ? "" : ` These files changed: ${names.split("\n").join(", ")}.`;
    return `You changed files after the last review.${listed} Call review and fix every blocking finding. If the product or the rig's checks write some of these files, add them to .gitignore instead.`;
  }
  if (last !== undefined && last.blocking > 0) return `The last review found ${last.blocking} blocking finding(s) and you have not changed anything since. Fix them, then call review again.`;
  return undefined;
}

/**
 * ralph の extension。止めるかどうかをモデルに決めさせない。builder が終わったと答えても、onYield の task が rig の
 * 確かめと動作確認の手順と review を見て、残っていれば continue で run に戻す。afterRun の task は確かめが通れば commit して tag を打ち、
 * 作業ツリーを git bundle にして残す。通らなければ最後に通った tag に戻し、次の run を壊れたビルドから始めさせない。
 * Geoffrey Huntley の Ralph の考え方を、Pi Durable の hook と task で作った。
 */
export function createRalphExtension(options: RalphOptions) {
  /**
   * run の最初の道具の段のあとに、前の run が afterRun を経ずに終わっていれば、作業ツリーを harness が記録した最後に通った commit
   * に戻す。turn の上限で落ちた run は afterRun が流れず、書きかけの作業ツリーが同じ sandbox に残る。戻さないと、次の run は壊れた
   * ビルドから始まる。この段の書き換えも戻るので、そのことを builder に伝える。
   */
  const Begin = defineTask<null, { phase: "begin" }, null>({
    name: "formica.ralph-begin",
    version: 1,
    initial: () => ({ phase: "begin" }),
    phases: {
      begin: async (_task, runtime, context) => {
        const run = (await runtime.snapshot(LiveDoc, runtime.conversationId, context))?.run?.first as number | undefined;
        const stored = await runtime.snapshot(RalphDoc, runtime.conversationId, context);
        let reset: string | undefined;
        let note = "";
        // 前の run が基盤の故障で止まったなら、作業ツリーは同じ volume に残っている。戻さずに続けさせる。
        const resumed = run !== undefined && stored?.run !== run && stored?.open === true && stored.interrupted === true;
        if (run !== undefined && stored?.run !== run && stored?.open === true && !resumed) {
          const env = await runtime.env(context).catch(() => undefined);
          if (env !== undefined) reset = await resetToStart(runtime, env, context);
          note = reset === undefined ? "" : await resetNote(env, context);
        }
        // 会話は commit の外で開く。commit の中で開くと、その会話の書き込みを待って止まる。
        const root = reset === undefined && !resumed ? undefined : await runtime.conversation(runtime.conversationId, context);
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(RalphDoc, runtime.conversationId);
          if (run !== undefined && doc.run !== run) {
            doc.run = run;
            doc.open = true;
            doc.continues = 0;
            doc.signature = "";
            doc.repeats = 0;
            delete doc.seen;
            delete doc.interrupted;
          }
          if (resumed) await root?.submit(tx, { type: "input", content: INTERRUPTED_NOTE, whenBusy: "steer" });
          if (reset !== undefined) {
            await root?.submit(tx, {
              type: "input",
              content: `The last run ended before formica could check it, so the working tree was reset to the last passing commit ${reset}. The changes from your first tool calls in this run were reset too; make them again.${note}`,
              whenBusy: "steer",
            });
          }
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  const Check = defineTask<null, { phase: "check" }, YieldDecision>({
    name: "formica.ralph-check",
    version: 1,
    initial: () => ({ phase: "check" }),
    phases: {
      check: async (_task, runtime, context) => {
        const run = (await runtime.snapshot(LiveDoc, runtime.conversationId, context))?.run?.first as number | undefined;
        const stored = (await runtime.snapshot(RalphDoc, runtime.conversationId, context)) ?? { continues: 0, tags: 0 };
        // 前の run が afterRun を経ずに終わっていれば、その数えはこの run のものではない。
        const fresh = run !== undefined && stored.run !== run;
        const counts = fresh ? { ...stored, continues: 0, signature: "", repeats: 0 } : stored;
        const reasons: string[] = [];
        // 失敗の形は、モデルに見せる末尾ではなく、確かめの出力の全体から作る。
        const shapes: string[] = [];
        const env = await runtime.env(context).catch(() => undefined);
        // 命令を流せない sandbox に builder を戻しても直せない。run を終え、afterRun が基盤の故障として残す。
        const down = env === undefined ? undefined : await sandboxFault(env, context);
        // builder が残した作業ツリーは、rig の確かめを流す前に読む。確かめや製品が作業ツリーに書くファイルを、builder の変更と取り違えない。
        // 道具を一度も呼ばずに答えた新しい run は Begin を通らない。前の run が afterRun を経ずに終わっていれば、ここで作業ツリーを
        // 戻し、やり直させる。
        if (fresh && stored.open === true && stored.interrupted !== true && env !== undefined && down === undefined) {
          const reset = await resetToStart(runtime, env, context);
          const kept = reset === undefined ? "" : await resetNote(env, context);
          if (reset !== undefined) {
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(RalphDoc, runtime.conversationId);
              doc.run = run;
              doc.open = true;
              doc.continues = 1;
              doc.signature = "";
              doc.repeats = 0;
              delete doc.seen;
              const decision: YieldDecision = { continue: `The last run ended before formica could check it, so the working tree was reset to the last passing commit ${reset}.${kept} Do the work, then finish.` };
              return { status: "terminal", outcome: { status: "completed", result: decision } };
            }, context);
            return;
          }
        }
        const state = down === undefined ? await treeState(env, context, await startOf(runtime, context)) : {};
        const seen = state.now;
        if (down === undefined && counts.continues < options.maxContinues) {
          let rig = await rigOf(runtime, context);
          if (env !== undefined && rig !== undefined) {
            const changed = await changedFiles(env, await touchedFrom(runtime, context), state.now, context);
            const verified = await verifyRig(env, rig, context, { video: true, ...(changed === undefined ? {} : { changed }) });
            // when が当てはまらない charter も求めない。まだ無い機能の charter は、その機能ができるまで歩けない。
            rig = verified.rig;
            for (const failure of verified.checks) {
              reasons.push(`The ${failure.name} check failed (${failure.result.command}):\n${tail(failure.result.output, 3000)}`);
              shapes.push(`The ${failure.name} check failed (${failure.result.command}) with exit ${failure.result.exitCode}\n${failure.result.output}`);
            }
            // 動くところまで仕上げるのが builder の責務。固定層の動作確認の手順を、起動した製品で通るまで続けさせる。
            for (const failure of verified.playbook) {
              reasons.push(`The playbook step ${failure}`);
              shapes.push(`The playbook step ${failure}`);
            }
            // 固定層が断る package を lockfile が固定していれば、終わるときの commit が落ちる。先に戻して別の版を選ばせる。
            for (const denied of (await scanLockfiles(env, context, options.rules?.())).denied) {
              reasons.push(`${denied}. Pick another version or another package, and update the lockfile.`);
              shapes.push(denied);
            }
          }
          // 探索の charter は、最後に書き換えたあとにブラウザや probe で歩き回り、通ったと記録したものだけを済とする。
          if (rig !== undefined) {
            const gate = await chartersGate(runtime, context);
            const left = gate ? await chartersLeft(runtime, rig, context, state.now, env === undefined ? undefined : (tree) => changedFiles(env, tree, state.now, context)) : [];
            if (left.length > 0) shapes.push(`charters left: ${left.map((c) => c.name).join(", ")}`);
            // charter は互いに関わらないので、subagent で並べて歩かせる。子はそれぞれ自分のブラウザを持ち、記録は親の結果に載る。
            const parallel = ` If you have the walk_charters tool, call it once with ${left.map((c) => c.name).join(", ")}: it walks every charter at the same time, one helper with its own browser per charter, and they record the charters themselves.`;
            if (left.length > 0) reasons.push(`Explore the product for these charters with the browser tool (or probe), look at your screenshots, and record each with record_exploration.${parallel}\n\n${left.map((c) => describeCharter(c, rig)).join("\n\n")}`);
          }
          const pending = await reviewPending(runtime, env, state, context);
          if (pending !== undefined) {
            reasons.push(pending);
            shapes.push(pending);
          }
        }
        const signature = reasons.length === 0 ? "" : failureSignature(shapes);
        const repeats = signature !== "" && signature === counts.signature ? (counts.repeats ?? 1) + 1 : 1;
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(RalphDoc, runtime.conversationId);
          if (fresh) {
            doc.continues = 0;
            doc.signature = "";
            doc.repeats = 0;
            delete doc.interrupted;
          }
          if (run !== undefined) {
            doc.run = run;
            doc.open = true;
          }
          if (seen !== undefined) doc.seen = seen;
          else delete doc.seen;
          doc.signature = signature;
          doc.repeats = repeats;
          let decision: YieldDecision = {};
          if (reasons.length > 0 && repeats < SAME_FAILURE_LIMIT) {
            doc.continues++;
            // 二度目の同じ失敗では、同じ直し方を繰り返さないよう、やり方を変えることを求める。
            const again = repeats === 2 ? "\n\nThis is the same failure as last time. Your last fix did not work: re-read the error, check your assumption with another tool, and take a different approach." : "";
            decision = { continue: `You are not done yet.\n\n${reasons.join("\n\n")}${again}\n\nFix these, then finish.` };
          }
          // 同じ形の失敗が続けば、戻すのをやめて run を終える。afterRun が最後に通った tag に戻し、失敗を結果に残す。
          return { status: "terminal", outcome: { status: "completed", result: decision } };
        }, context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  type CommitState = { phase: "commit" } | { phase: "verify"; now?: string; unreviewed?: string } | { phase: "reset"; reason: string };
  const Commit = defineTask<null, CommitState, null>({
    name: "formica.ralph-commit",
    version: 1,
    initial: () => ({ phase: "commit" }),
    phases: {
      commit: (task, runtime, context) => commitRun(task.state.checkpoint, runtime, context),
      verify: (task, runtime, context) => commitRun(task.state.checkpoint, runtime, context),
      reset: (task, runtime, context) => commitRun(task.state.checkpoint, runtime, context),
    },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  /**
   * afterRun の commit。builder の残した作業ツリーを読んで review の残りを決め、checkpoint に残してから確かめを流す。phase が頭から
   * 流れ直しても、確かめが作業ツリーに書いたファイルで判断を変えず、commit するのも review が見た作業ツリーにする。
   */
  const commitRun = async (checkpoint: CommitState, runtime: AnyRuntime, context: Context): Promise<void> => {
    {
      {
        // sandbox を取り直す途中で投げるのも、命令を流せない sandbox と同じく基盤の故障として残す。
        let lost: string | undefined;
        const env = await runtime.env(context).catch((error: unknown) => {
          lost = error instanceof Error ? error.message : String(error);
          return undefined;
        });
        const rig = await rigOf(runtime, context);
        const request = (await runtime.snapshot(RequestDoc, runtime.conversationId, context))?.data ?? {};
        const counts = (await runtime.snapshot(RalphDoc, runtime.conversationId, context)) ?? { continues: 0, tags: 0 };
        const cost = await conversationCost(runtime, runtime.conversationId, context);
        if (lost !== undefined) return failInfra(runtime, tail(lost, 600), cost, context);
        if (env === undefined || rig === undefined) {
          await runtime.commit(async (tx) => {
            (await tx.doc(ResultDoc, runtime.conversationId)).value = { status: "failed", reason: "no sandbox or rig", cost };
            return { status: "terminal", outcome: { status: "completed", result: null } };
          }, context);
          return;
        }
        // sandbox が命令を流せないなら、確かめも作業ツリーの巻き戻しもできない。コードの落ちと取り違えず、基盤の故障として返す。
        const before = await sandboxFault(env, context);
        if (before !== undefined) return failInfra(runtime, before, cost, context);
        if (checkpoint.phase === "reset") {
          // harness が記録した、最後に通った commit か土台の commit に戻す。次の run は通るビルドから始まる。tag の名前で戻すと、
          // builder が sandbox で git tag -f で動かした先に戻ってしまう。戻すのは何度流しても同じ。
          const target = await startOf(runtime, context);
          if (target !== undefined) {
            const reset = await sh(env, `git reset -q --hard ${target} && git clean -qfd`, context);
            if (reset.exitCode !== 0) throw new Error(`could not reset the worktree to ${target}: ${tail(reset.output, 500)}`);
          }
          await runtime.commit(async (tx) => {
            (await tx.doc(ResultDoc, runtime.conversationId)).value = { status: "failed", reason: checkpoint.reason, resetTo: target ?? "", cost };
            // 次の run は失敗の数えを初めからにする。前の run の形が残ると、次の run の最初の失敗で戻さなくなる。
            const ralph = await tx.doc(RalphDoc, runtime.conversationId);
            ralph.continues = 0;
            ralph.signature = "";
            ralph.repeats = 0;
            delete ralph.seen;
            ralph.open = false;
            delete ralph.interrupted;
            return { status: "terminal", outcome: { status: "completed", result: null } };
          }, context);
          return;
        }
        if (checkpoint.phase === "commit") {
          const read = await treeState(env, context, await startOf(runtime, context));
          // 最後の onYield が確かめの前に読んだ作業ツリーを、builder の残したものとして読む。
          const state = counts.seen !== undefined && read.now !== undefined ? { ...read, now: counts.seen } : read;
          // 同じ失敗の繰り返しや戻す回数の上限で onYield が止めても、review の直すべき所見を残したまま commit しない。
          const unreviewed = await reviewPending(runtime, env, state, context);
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "verify", ...(state.now === undefined ? {} : { now: state.now }), ...(unreviewed === undefined ? {} : { unreviewed }) } }), context);
          return;
        }
        const { now, unreviewed } = checkpoint;
        // builder の確かめの run は、playbook のブラウザの動きも録り、PR に動くところを残す。それまでに歩き回った長い動画は先に消す。
        await resetRecordings(env, context).catch(() => undefined);
        const changed = await changedFiles(env, await touchedFrom(runtime, context), now, context);
        const verified = await verifyRig(env, rig, context, { video: true, ...(changed === undefined ? {} : { changed }) });
        const unexplored = (await chartersGate(runtime, context)) ? await chartersLeft(runtime, verified.rig, context, now, (tree) => changedFiles(env, tree, now, context)) : [];
        // 固定層が断る package@version を lockfile が固定していれば、確かめが通っても通ったものとして残さない。
        const locks = await scanLockfiles(env, context, options.rules?.());
        const failures = [
          ...locks.denied.map((reason) => ({ name: "denylist", result: { command: "lockfile denylist", exitCode: 1, output: reason } })),
          ...verified.checks,
          // 動作確認の手順が通らない作業ツリーは、通ったものとして残さない。
          ...verified.playbook.map((reason) => ({ name: "playbook", result: { command: "playbook", exitCode: 1, output: reason } })),
          // 歩き回って確かめていない charter が残る作業ツリーも、通ったものとして残さない。
          ...unexplored.map((c) => ({ name: "explore", result: { command: `charter ${c.name}`, exitCode: 1, output: `the charter ${c.name} was not explored and recorded as passed after the last change` } })),
          ...(unreviewed === undefined ? [] : [{ name: "review", result: { command: "review", exitCode: 1, output: unreviewed } }]),
        ];
        if (failures.length > 0) {
          // 確かめの途中で sandbox が止まったなら、落ちたのはコードではなく基盤。plan を割っても直らない。
          const during = await sandboxFault(env, context);
          if (during !== undefined) return failInfra(runtime, during, cost, context);
          // 落ちたと決めたことを先に残してから戻す。戻したあとで phase が頭から流れ直すと、戻した作業ツリーで確かめが通り、
          // 落ちた作業ツリーを通ったものとして commit してしまう。
          const reason = failures.map((f) => `${f.name}: ${tail(f.result.output, 1500)}`).join("\n");
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "reset", reason } }), context);
          return;
        }
        const title = String((request.item as { title?: string } | undefined)?.title ?? "work item").replace(/'/g, "");
        // commit と tag が失敗したまま bundle を作ると、古い HEAD を通ったものとして渡してしまう。どちらも確かめる。
        // commit するのは review が見た作業ツリー。確かめと製品があとから作業ツリーに書いたファイルは入れない。作業ツリーを読めなかった
        // ときだけ、今の作業ツリーをそのまま積む。
        const stage = now === undefined ? "git add -A" : `git read-tree ${now}`;
        // commit の trailer に来歴を残す。trailer の値は引用符を落としてあり、sandbox の shell の引数を分けない。
        const provenance = options.provenance === undefined ? undefined : { ...options.provenance(rig.pool), ...withIssue(requestIssue(request)) };
        const trailers = provenance === undefined ? "" : ` ${trailerArgs(provenance)}`;
        const committed = await sh(env, `${stage} && (git diff --cached --quiet HEAD || ${GIT} commit -qm 'ralph: ${title}'${trailers})`, context);
        if (committed.exitCode !== 0) throw new Error(`could not commit the passing work: ${tail(committed.output, 500)}`);
        const tag = `ralph-${counts.tags + 1}`;
        const tagged = await sh(env, `git tag -f ${tag}`, context);
        if (tagged.exitCode !== 0) throw new Error(`could not tag the passing work: ${tail(tagged.output, 500)}`);
        const snapshot = await snapshotWorktree(env, options.objects, { workdir: env.cwd, prefix: `bundles/${options.sessionId}`, tag }, context);
        // 通した commit の証拠を集める。集められなくても、通った作業は通ったものとして残す。証拠は PR を読む人のためのもので、
        // 判定には使わない。
        const evidence = await gatherEvidence(runtime, env, options.objects, { prefix: `bundles/${options.sessionId}/evidence/${snapshot.sha}`, sha: snapshot.sha, rig: verified.rig, verified, now, lockfiles: locks.lockfiles, ...(provenance === undefined ? {} : { provenance }) }, context).catch(() => undefined);
        const summary = await runSummary(runtime, context);
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(WorktreeDoc, runtime.conversationId);
          doc.sha = snapshot.sha;
          doc.bundleKey = snapshot.bundleKey;
          doc.tag = tag;
          doc.workdir = env.cwd;
          // when で外した確かめは、PR に残す確かめの証拠に通ったものとして書かない。
          (await tx.doc(ResultDoc, runtime.conversationId)).value = {
            status: "done",
            sha: snapshot.sha,
            tag,
            bundleKey: snapshot.bundleKey,
            cost,
            ...(verified.skipped.length === 0 ? {} : { skipped: [...verified.skipped] }),
            ...(evidence === undefined ? {} : { evidenceKey: evidence }),
            ...(summary === undefined ? {} : { summary }),
          };
          const ralph = await tx.doc(RalphDoc, runtime.conversationId);
          ralph.tags = counts.tags + 1;
          ralph.continues = 0;
          ralph.signature = "";
          ralph.repeats = 0;
          delete ralph.seen;
          ralph.open = false;
          delete ralph.interrupted;
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
      }
    }
  };

  // 終わる前を待たずに、いつでも確かめと動作確認を流せる道具。単体テストで瞬時に、起動した製品で端から端まで、どちらの答えも
  // 作業の途中で受け取らせる。onYield と afterRun が流すものと同じなので、ここで通れば終わるときにも通る。
  const verify = defineTool({
    name: "verify",
    description:
      "Run the rig's checks (unit tests, type checks) in your sandbox, then restart the product with its services and run the fixed layer's end-to-end playbook against it. Returns what failed, with output. Call it after each meaningful change instead of guessing; you are done only when it passes.",
    parameters: obj({ only: opt(oneOf(["checks", "playbook"])) }),
    execute: async (args, api, context) => {
      const env = api.env;
      const data = (await api.snapshot(RequestDoc, api.conversationId, context))?.data ?? {};
      if (env === undefined || data.rig === undefined) return { output: [{ type: "text" as const, text: "No sandbox or rig for this conversation." }], isError: true };
      const applicable = await applicableRig(env, parseRigManifest(data.rig), context);
      const rig = applicable.rig;
      const lines: string[] = [];
      // 外したものを知らせる。まだ無い機能の確かめは、when が当てはまるまで求めない。
      if (applicable.skipped.length > 0) lines.push(`Skipped because their when does not hold yet: ${applicable.skipped.join("; ")}.`);
      if (args.only !== "playbook") {
        // 固定層が断る package を lockfile に入れたら、確かめの道具も落とす。終わるときの確かめと同じく commit できない。
        const locks = await scanLockfiles(env, context, options.rules?.());
        if (locks.denied.length > 0) lines.push(`The lockfile check failed:\n${locks.denied.join("\n")}`);
        const failures = await runRigChecks(env, rig, context).catch((error: unknown) => [
          { name: "services", result: { command: "start the rig's services", exitCode: 1, output: (error as Error).message } },
        ]);
        lines.push(failures.length === 0 ? `Checks passed: ${rig.checks.map((c) => c.name).join(", ")}.` : failures.map((f) => `The ${f.name} check failed (${f.result.command}):\n${tail(f.result.output, 3000)}`).join("\n\n"));
      }
      if (args.only !== "checks") {
        const steps = rig.playbook ?? [];
        let failures: string[];
        try {
          failures = await runPlaybook(env, rig, context, true);
        } catch (error) {
          failures = [`the product did not start: ${(error as Error).message}`];
        }
        lines.push(steps.length === 0 ? "The rig has no playbook." : failures.length === 0 ? `Playbook passed: ${steps.map((s) => s.name).join(", ")}.` : failures.map((f) => `The playbook step ${f}`).join("\n\n"));
      }
      const failed = lines.some((l) => !/^(Checks passed|Playbook passed|The rig has no playbook|Skipped because)/.test(l));
      return { output: [{ type: "text" as const, text: lines.join("\n\n") }], isError: failed };
    },
  });

  return defineExtension({
    name: "formica.ralph",
    tools: [verify],
    tasks: [Begin, Check, Commit],
    hooks: [
      hook(GenerationTask, {
        // 新しい run の最初の道具の段でだけ Begin を流す。ほかの段では何も足さない。
        afterTools: async (_assistant, _results, api, context) => {
          const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.first as number | undefined;
          const stored = await api.snapshot(RalphDoc, api.conversationId, context);
          return run !== undefined && stored?.run !== run ? { tasks: [hookTask(Begin, null)] } : undefined;
        },
        onYield: () => ({ tasks: [hookTask(Check, null)] }),
        afterRun: () => ({ tasks: [hookTask(Commit, null)] }),
      }),
    ],
  });
}
