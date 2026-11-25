import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTask, defineTool, SubmissionSettled } from "@earendil-works/pi-durable";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { isStopped, textOf, type RoleConfig } from "@formica/core";
import { viewForAgent } from "@formica/policy";
import { createContextExtension } from "../extensions/context.ts";
import { EvaluationBusy, type Evaluations } from "../loops/evaluation.ts";
import { commentOnce, LABELS } from "../extensions/github.ts";
import { conversationCost } from "../usage.ts";
import { withRetries } from "../phases.ts";
import type { RoleRuntime } from "../worker.ts";
import { asSession, githubExtension, openRole, outputRefusal, type RoleDeps } from "./common.ts";
import { HARNESS_IMPROVED_MARK } from "./pm.ts";
import { DEFAULT_CONFIGS } from "./prompts.ts";
import { nextHour } from "./schedule.ts";

/** 覚え書きを退かせるまでの日数。使われ続ける教えは、builder がまた retain するので新しくなる。 */
export const MEMORY_MAX_AGE_DAYS = 90;

const text = (value: string) => [{ type: "text" as const, text: value }];
const POLL_MS = 60_000;

type Hypothesis = { at: number; hypothesis: string; evidence: string[] };
type Proposal = { at: number; role: "planner" | "builder"; version: number; reason: string };

/** Outer Loop の記録。仮説と、足した版と、最後に読んだ反応の時刻。Harness Improvement Loop が読む。 */
/** dayStartCost は、その日の改善を始めたときの会話の累計の費用。予算はその日に使った分だけと比べる。 */
/** list_reactions が一度に返す反応の数。 */
const REACTIONS_PAGE = 200;

export const OuterDoc = defineDoc<{ since: string; until?: string; hypotheses: Hypothesis[]; proposals: Proposal[]; dayStartCost?: number }>({
  kind: "formica.outer",
  version: 1,
  scope: "session",
  initial: () => ({ since: "1970-01-01T00:00:00.000Z", hypotheses: [], proposals: [] }),
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

/** その日の改善に使ったお金。累計から、その日を始めた時点の累計を引く。 */
export const spentToday = (total: number, dayStart: number): number => Math.max(0, total - dayStart);

export interface InnerResult {
  readonly key: string;
  readonly status: string;
  readonly attempts: number;
  readonly note?: string;
}

/** Outer の改善役の依存。採否を決める道具は持たない。採否は固定層のイメージの採点する Job が決める。 */
export interface OuterDeps extends RoleDeps {
  readonly evaluations: Evaluations;
  /** PM の backlog を読む。Inner Loop の結果を、PM の session に書かずに見る。 */
  readonly innerResults: () => Promise<readonly InnerResult[]>;
  /** Inner Loop の一つの task の planner と builder の session ログの要約。 */
  readonly innerSession?: (key: string) => Promise<string>;
}

type DailyState =
  | { phase: "wait" }
  | { phase: "ask"; at: number }
  | { phase: "bench"; at: number }
  | { phase: "decide"; at: number };

/**
 * Outer Loop の役割。毎日、閉じた PR のレビュー、Slack の反応、revert と reopen、merge 後の Sentry と alarm、
 * Inner Loop の結果を読み、何が悪かったかという仮説に直してから、planner と builder の設定の新しい版を足す。
 * 反応の文章を prompt にそのまま貼らず、文章は信頼する送信者の分だけを読む。scenario は書けない。回帰の scenario は、QA が人の
 * 閉じた PR と revert を知らせで受けて自分で書く。採否は固定層の Rego が決め、採った版は registry の差し替えで反映し、改善を待つ
 * Issue にコメントで知らせる。
 */
export function outerRole(deps: OuterDeps): RoleRuntime {
  return {
    role: "outer",
    async open(session, context: Context) {
      const events = deps.events;
      if (events === undefined) throw new Error("outer needs the event store");

      const listReactions = defineTool({
        name: "list_reactions",
        description:
          "List reactions since the last run, a page at a time. Text appears only for trusted senders; others show as counts and IDs. When the output says there are more, call again with the next page.",
        parameters: obj({ page: opt(int({ minimum: 0 })) }),
        replay: "safe",
        execute: async (args, api, ctx) => {
          const doc = await api.snapshot(OuterDoc, ctx);
          const since = doc?.since ?? "1970-01-01T00:00:00.000Z";
          // 一日の反応が一度に読める数を超えても、続きの page で残りを読めるようにする。日の終わりには since を進めるので、
          // ここで読み残すと二度と読まれない。
          const page = args.page ?? 0;
          const reactions = await events.since(since, REACTIONS_PAGE, page * REACTIONS_PAGE, doc?.until);
          const views = await Promise.all(
            reactions.map(async (event) => viewForAgent(deps.policy(), event, event.bodyRef === undefined ? undefined : textOf(await deps.objects.get(event.bodyRef)))),
          );
          const more = reactions.length === REACTIONS_PAGE ? `\n\nThere are more reactions; call list_reactions with page ${page + 1}.` : "";
          return { output: text((views.map((v) => v.text).join("\n\n") || "No reactions.") + more) };
        },
      });
      const readInner = defineTool({
        name: "read_inner_session",
        description: "Read the session log of one Inner Loop task by its backlog key: what the planner and builder said, which tools they called and which failed.",
        parameters: obj({ key: str({ minLength: 1 }) }),
        replay: "safe",
        execute: async (args) => {
          if (deps.innerSession === undefined) return { output: text("Inner Loop session logs are not available here."), isError: true };
          return { output: text(await deps.innerSession(args.key)) };
        },
      });
      const listInner = defineTool({
        name: "list_inner_results",
        description: "List the outcomes of Inner Loop tasks from the PM's backlog.",
        parameters: obj({}),
        replay: "safe",
        execute: async () => {
          const results = await deps.innerResults();
          return { output: text(results.map((r) => `${r.key}: ${r.status} after ${r.attempts} attempt(s). ${r.note ?? ""}`).join("\n") || "No tasks yet.") };
        },
      });
      const recordHypothesis = defineTool({
        name: "record_hypothesis",
        description: "Record what went wrong as a hypothesis in your own words, with the IDs of the reactions behind it.",
        parameters: obj({ hypothesis: str({ minLength: 1, maxLength: 2000 }), evidence: arr(str(), { minItems: 1 }) }),
        execute: async (args, api, ctx) => {
          await api.commit(async (tx) => {
            (await tx.doc(OuterDoc)).hypotheses.push({ at: api.now(), hypothesis: args.hypothesis, evidence: [...args.evidence] });
          }, ctx);
          return { output: text("Recorded.") };
        },
      });
      const proposeConfig = defineTool({
        name: "propose_config",
        description: "Propose a new version of the planner's or builder's prompt, skills and tool settings. It is adopted only if the fixed layer's adoption rule passes.",
        parameters: obj({
          role: oneOf(["planner", "builder"] as const),
          instructions: str({ minLength: 1 }),
          skills: opt(arr(obj({ name: str(), text: str() }))),
          maxContinues: opt(int({ minimum: 1, maximum: 20 })),
          reason: str({ minLength: 1 }),
        }),
        execute: async (args, api, ctx) => {
          const current: RoleConfig = (await deps.configs.active(args.role))?.data ?? DEFAULT_CONFIGS[args.role];
          const data: RoleConfig = {
            instructions: args.instructions,
            skills: args.skills ?? current.skills,
            tools: { ...current.tools, ...(args.maxContinues === undefined ? {} : { maxContinues: args.maxContinues }) },
          };
          const version = await deps.configs.propose(args.role, data, "outer", args.reason);
          await api.commit(async (tx) => {
            (await tx.doc(OuterDoc)).proposals.push({ at: api.now(), role: args.role, version, reason: args.reason });
          }, ctx);
          return { output: text(`Proposed ${args.role} version ${version}. It is benchmarked before adoption.`) };
        },
      });

      const abandonDay = async (proposals: readonly { readonly at: number; readonly role: string; readonly version: number }[], at: number) => {
        for (const p of proposals.filter((x) => x.at >= at)) {
          for (const id of [`outer-${at}-baseline`, `outer-${at}-${p.role}-${p.version}`]) await deps.evaluations.abandon?.(id);
        }
      };
      const Daily = withRetries(defineTask<null, DailyState, null>({
        name: "formica.outer-daily",
        version: 1,
        initial: () => ({ phase: "wait" }),
        phases: {
          wait: async (_task, runtime, ctx) => {
            const at = nextHour(runtime.now(), deps.rules().schedule.outerHourUtc);
            await runtime.sleepUntil(at, { phase: "ask", at }, ctx);
          },
          ask: async (task, runtime, ctx) => {
            if (task.state.checkpoint.phase !== "ask") return;
            const at = task.state.checkpoint.at;
            if (isStopped(deps.rules(), "outer") || isStopped(deps.rules(), "inner")) return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            // 毎日、リポジトリの覚え書きを整理する。同じ教えの古い写しと、90 日より古い覚え書きを退かせ、次の run を古い教えで
            // 迷わせない。Devin の Dreaming に倣う。
            let retired = 0;
            for (const repo of deps.rules().allowlist.repos) retired += (await deps.memory?.consolidate?.(repo, { maxAgeDays: MEMORY_MAX_AGE_DAYS }))?.retired ?? 0;
            const root = await runtime.conversation(runtime.conversationId, ctx);
            const startCost = await conversationCost(runtime, runtime.conversationId, ctx);
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(OuterDoc);
              doc.dayStartCost = startCost;
              // その日に読む反応は、予定の時刻より前に記録されたものだけ。終わりに since をこの時刻まで進めるので、あとから
              // 記録された反応は次の日に一度だけ読まれる。
              doc.until = new Date(at).toISOString();
              await root?.submit(tx, {
                type: "input",
                content: `Daily improvement: read the reactions and the Inner Loop results, record hypotheses, and propose configuration changes that would have prevented the problems. Today ${retired} stale or duplicate repository lesson(s) were retired.`,
                requestId: `outer:${at}`,
                notify: { taskId: task.id, key: `day-${at}` },
              });
              return { status: "sleeping", signals: [SubmissionSettled.key(`day-${at}`)], checkpoint: { phase: "bench", at } };
            }, ctx);
          },
          bench: async (task, runtime, ctx) => {
            if (task.state.checkpoint.phase !== "bench") return;
            // 停止スイッチが入ったら、評価も版の有効化もせず、次の日を待つ。
            if (isStopped(deps.rules(), "outer")) {
              // 始めたその日の評価は、結果を読まないので消す。残すと流す Job がお金を使い続け、評価の印がほかの評価を待たせる。
              await abandonDay(((await runtime.snapshot(OuterDoc, ctx))?.proposals ?? []), task.state.checkpoint.at);
              return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            }
            const at = task.state.checkpoint.at;
            // 評価の中の formica と採点する Job の judge と QA も本番の固定層の決まりで動くので、Inner Loop が止まっている間は
            // 中身の無い評価になる。流さずに次の日を待ち、その日の反応は次の回に読み直す。
            if (isStopped(deps.rules(), "inner")) {
              await abandonDay(((await runtime.snapshot(OuterDoc, ctx))?.proposals ?? []), at);
              return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            }
            const proposals = ((await runtime.snapshot(OuterDoc, ctx))?.proposals ?? []).filter((p) => p.at >= at);
            // 回帰 scenario は足したが、その日に提案が無ければ、評価は流さずに終える。
            if (proposals.length === 0) return void (await finish(runtime, at, ctx));
            for (const p of proposals) {
              // QA が人の閉じた PR と revert から書いてきた回帰 scenario のすべてと、同じ固定のベンチマークで、新しい版と今の版を
              // 比べる。今の版で落ちる回帰 scenario を新しい版が通さなければ、採用条件の Rego が拒む。
              const regressionPrefix = REGRESSION_PREFIX;
              // 今の版は役割によらず今有効な設定の同じベンチマークなので、その日の提案すべてで一つを流して比べる。
              const baseline = `outer-${at}-baseline`;
              // 候補の版を採点する Job が、今の版のベンチマークの点と比べて採否まで決める。Outer は自分で採否を決めない。
              // 評価は一つずつ流す。今の版を流し終えてから新しい版を流し、同じ時に走る相手の評価を書き換えられないようにする。
              const steps = [
                { id: baseline, variant: { role: p.role, regressionPrefix } },
                { id: `outer-${at}-${p.role}-${p.version}`, variant: { role: p.role, version: p.version, regressionPrefix, against: baseline } },
              ];
              for (const step of steps) {
                // 今の版のベンチマークが失敗したら、比べる相手が無いので新しい版は流さない。流しても採点する Job が来ない点を
                // 待ち続け、その間ほかの評価を止めるだけになる。decide では、点の無い提案を採らない。
                if (step.id !== baseline && (await deps.evaluations.benchmarkResult(baseline)) === "failed") break;
                if ((await runtime.memo<boolean>(`started-${step.id}`, ctx)) === undefined) {
                  try {
                    await deps.evaluations.startBenchmark(step.id, step.variant);
                  } catch (error) {
                    // ほかの評価が終わるまで待つ。始めた Job は同じ名前で始め直しても一つしかできない。
                    if (error instanceof EvaluationBusy) return void (await runtime.sleepUntil(runtime.now() + POLL_MS, { phase: "bench", at }, ctx));
                    throw error;
                  }
                  await runtime.memo(`started-${step.id}`, true, ctx);
                }
                if ((await deps.evaluations.benchmarkResult(step.id)) === undefined) return void (await runtime.sleepUntil(runtime.now() + POLL_MS, { phase: "bench", at }, ctx));
              }
            }
            await runtime.sleepUntil(runtime.now() + POLL_MS, { phase: "decide", at }, ctx);
          },
          decide: async (task, runtime, ctx) => {
            if (task.state.checkpoint.phase !== "decide") return;
            // 停止スイッチが入ったら、評価も版の有効化もせず、次の日を待つ。
            if (isStopped(deps.rules(), "outer")) {
              // 始めたその日の評価は、結果を読まないので消す。残すと流す Job がお金を使い続け、評価の印がほかの評価を待たせる。
              await abandonDay(((await runtime.snapshot(OuterDoc, ctx))?.proposals ?? []), task.state.checkpoint.at);
              return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            }
            const at = task.state.checkpoint.at;
            const proposals = ((await runtime.snapshot(OuterDoc, ctx))?.proposals ?? []).filter((p) => p.at >= at);
            const adopted: string[] = [];
            for (const p of proposals) {
              // 比べた今の版のベンチマークも、終わったことを見届ける。見届けると評価の印が外れ、Meta の候補を止めなくなる。
              const baseline = await deps.evaluations.benchmarkResult(`outer-${at}-baseline`);
              // 今の版が失敗した提案は、新しい版を流していないので採らない。
              const judged = baseline === "failed" ? "failed" : await deps.evaluations.outerDecision(`outer-${at}-${p.role}-${p.version}`);
              if (judged === undefined || baseline === undefined) {
                // まだ終わっていない。眠ってから見直す。
                await runtime.sleepUntil(runtime.now() + POLL_MS, { phase: "decide", at }, ctx);
                return;
              }
              const decisionKey = `decision-${p.role}-${p.version}`;
              // 前の巡回で決めた結果も、採ったものは PM への知らせに入れる。眠って起きたあとでも知らせを落とさない。
              const earlier = await runtime.memo<boolean>(decisionKey, ctx);
              if (earlier !== undefined) {
                if (earlier) adopted.push(`${p.role} v${p.version}`);
                continue;
              }
              // 決定がこの版についてのものでなければ採らない。一日に採るのは一つだけにする。どの提案も今の設定に一つの版だけを
              // 替えた形でベンチマークしたので、二つ目を重ねて有効にすると、一度もベンチマークしていない組み合わせが本番で動く。
              const judgedAllow = judged !== "failed" && judged.role === p.role && judged.version === p.version && judged.allow;
              const decision = { allow: judgedAllow && adopted.length === 0 };
              if (decision.allow) {
                await deps.configs.activate(p.role, p.version);
                adopted.push(`${p.role} v${p.version}`);
              }
              await runtime.memo(decisionKey, decision.allow, ctx);
            }
            // 改善を待っていた Issue に、改善したことを書く。PM はそれを見て、改善された harness でもう一度実装させる。
            if (adopted.length > 0) await announceImprovement(deps, `adopted ${adopted.join(", ")}`, `outer:${at}`);
            await finish(runtime, at, ctx);
          },
        },
        abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
      }), {
        // 毎日や毎週の task が投げても、その回だけを諦めて次の回を待つ。faulted で終わると、次の回が二度と来ない。
        giveUp: async (task, runtime, _error, ctx) => {
          const checkpoint = task.state.checkpoint;
          if (checkpoint.phase === "bench" || checkpoint.phase === "decide") await abandonDay(((await runtime.snapshot(OuterDoc, ctx))?.proposals ?? []), checkpoint.at);
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx);
        },
        ...(deps.log === undefined ? {} : { log: deps.log }),
      });

      const finish = async (runtime: Parameters<(typeof Daily.definition.phases)["wait"]>[1], at: number, ctx: Context) => {
        await runtime.commit(async (tx) => {
          (await tx.doc(OuterDoc)).since = new Date(at).toISOString();
          return { status: "running", checkpoint: { phase: "wait" } };
        }, ctx);
      };

      const opened = await openRole(
        session,
        deps,
        {
          role: "outer",
          loop: "outer",
          defaultMode: "light",
          tasks: [Daily],
          extensions: [
            githubExtension(deps, "outer", []),
            defineExtension({ name: "formica.outer", tools: [listReactions, listInner, readInner, recordHypothesis, proposeConfig] }),
            createContextExtension({ contextWindow: deps.contextWindow ?? 200_000 }),
          ],
          maxTurns: 40,
        },
        context,
      );
      // Outer Loop の予算は固定層にあり、一日の改善ごとの上限になる。会話は何年も続くので、累計ではなく、
      // その日に始めた時点からの差分と比べる。超えたら、その日の改善だけを止める。
      const overBudget = async (ctx: Context) => {
        const start = (await opened.harness.snapshot(OuterDoc, ctx))?.dayStartCost ?? 0;
        return spentToday(await conversationCost(opened.harness, opened.root.id, ctx), start) > deps.rules().budgets.outer.maxCostUsd;
      };
      await opened.harness.commit(async (tx) => {
        const { items } = await tx.scanTasks({ kind: Daily.definition.name }, 1);
        if (items.length === 0) await tx.createTask(Daily, null, { ownership: { kind: "conversation" }, conversationId: opened.root.id, background: true });
      }, context);
      return asSession(opened, {
        refresh: async (ctx) => {
          await opened.refresh(ctx);
          if (await overBudget(ctx)) await opened.root.abort(ctx);
        },
      });
    },
  };
}

/** 回帰の scenario の置き場。QA が人の閉じた PR と revert から書いたものが、リポジトリと PR ごとにここに入る。 */
export const REGRESSION_PREFIX = "holdout/regression/";

/**
 * 改善を待っている Issue に、harness が良くなったことを書く。PM はこの知らせを見て formica:blocked を外し、builder がもう一度
 * 最初から実装する。改善役は PM の会話に直接書かず、人間と同じく Issue のコメントで知らせる。
 */
export async function announceImprovement(deps: RoleDeps, what: string, once: string): Promise<void> {
  const identity = deps.identity;
  if (identity === undefined) return;
  for (const repo of deps.rules().allowlist.repos) {
    if (outputRefusal(deps, "outer", "github_comment", repo) !== undefined) continue;
    for (const issue of await identity.github.listIssues(repo, { state: "open", labels: [LABELS.blocked] })) {
      if (issue.pull_request !== undefined) continue;
      await commentOnce(identity.github, repo, issue.number, `${HARNESS_IMPROVED_MARK}\nThe harness improved: ${what}. This issue can be implemented again from scratch.`, once, identity.login);
    }
  }
}
