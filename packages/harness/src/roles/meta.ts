import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTask, defineTool, SubmissionSettled } from "@earendil-works/pi-durable";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";
import { isStopped, textOf, type Role } from "@formica/core";
import { viewForAgent } from "@formica/policy";
import { snapshotWorktree } from "@formica/sandbox";
import { sh } from "../checks.ts";
import { RequestDoc } from "../docs.ts";
import { CodingExtension } from "../extensions/coding.ts";
import { createTodoExtension } from "../extensions/todo.ts";
import { createContextExtension } from "../extensions/context.ts";
import { createReviewExtension } from "../extensions/review.ts";
import { EvaluationBusy, type Evaluations } from "../loops/evaluation.ts";
import { ciConclusion } from "../ci.ts";
import { commentOnce } from "../extensions/github.ts";
import { fetchBranch, pushBundle } from "../git-remote.ts";
import { ProvisionExtension } from "../sandbox-env.ts";
import { withRetries } from "../phases.ts";
import type { RoleRuntime } from "../worker.ts";
import { asSession, assertOutput, githubExtension, loadRig, openRole, outputRefusal, type OpenedRole, type RoleDeps } from "./common.ts";
import type { InnerResult } from "./outer.ts";
import { nextWeekday } from "./schedule.ts";

const text = (value: string) => [{ type: "text" as const, text: value }];
const POLL_MS = 60_000;
const DAY = 24 * 60 * 60 * 1000;

type Change = { at: number; sha: string; base: string; bundleKey: string; title: string; body: string; paths: string[] };

/** Harness Improvement Loop の記録。出した変更と、その採否。 */
export const MetaDoc = defineDoc<{ changes: Change[]; decisions: { at: number; sha: string; allow: boolean; reasons: string[] }[]; weekStartCost?: number; pulls?: Record<string, number> }>({
  kind: "formica.meta",
  version: 1,
  scope: "session",
  initial: () => ({ changes: [], decisions: [] }),
  checkpointWhen: () => false,
});

/** Meta の改善役の依存。採否を決める道具は持たない。採否は固定層のイメージの採点する Job が決める。 */
export interface MetaDeps extends RoleDeps {
  readonly evaluations: Evaluations;
  readonly innerResults: () => Promise<readonly InnerResult[]>;
  /** formica 自身のリポジトリ。Meta の改善役が PR を出す先。 */
  readonly formicaRepo: string;
}

type WeeklyState =
  | { phase: "wait" }
  | { phase: "base"; at: number }
  | { phase: "ask"; at: number }
  | { phase: "publish"; at: number }
  | { phase: "ci"; at: number; deadline: number }
  | { phase: "replay"; at: number }
  | { phase: "decide"; at: number }
  | { phase: "merged"; at: number };

/**
 * Harness Improvement Loop の役割。毎週、Outer Loop が入れた変更の履歴とそのあとの Inner Loop の推移を読み、Outer Loop の手順と
 * このループ自身を含む formica のコードを直して PR を出す。採否は、記録したイベントの流れを新旧の formica で同じ予算で再生し、
 * 固定層の Rego が決める。採点する Job が採ると決めた commit だけが、ruleset の条件の commit status を得て、GitHub が auto-merge
 * する。反映は rolling update で、戻すときは git revert。
 */
export function metaRole(deps: MetaDeps): RoleRuntime {
  const identity = deps.identity;
  if (identity === undefined) throw new Error("meta needs its GitHub App");
  return {
    role: "meta",
    async open(session, context: Context) {
      const configHistory = defineTool({
        name: "list_config_history",
        description: "List the configuration versions the Outer Loop proposed and adopted for the planner and the builder.",
        parameters: obj({}),
        replay: "safe",
        execute: async () => {
          const lines: string[] = [];
          for (const role of ["planner", "builder"] as Role[]) {
            for (const v of await deps.configs.history(role, 20)) lines.push(`${role} v${v.version}${v.active ? " (active)" : ""}: ${v.reason}`);
          }
          return { output: text(lines.join("\n") || "No versions yet.") };
        },
      });
      // 閉じた PR のレビューと外からの反応。tenets のとおり Harness Improvement Loop の入力にもする。文章は信頼する送信者の分だけ。
      const reactions = defineTool({
        name: "list_recent_reactions",
        description:
          "List the reactions of the last week, such as closed pull requests and their reviews, a page at a time. Text appears only for trusted senders; others show as counts and IDs.",
        parameters: obj({ page: opt(int({ minimum: 0 })) }),
        replay: "safe",
        execute: async (args) => {
          if (deps.events === undefined) return { output: text("Reactions are not available here."), isError: true };
          const page = args.page ?? 0;
          const since = new Date((deps.now ?? Date.now)() - 7 * 24 * 60 * 60 * 1000).toISOString();
          const found = await deps.events.since(since, 200, page * 200);
          const views = await Promise.all(found.map(async (event) => viewForAgent(deps.policy(), event, event.bodyRef === undefined ? undefined : textOf(await deps.objects.get(event.bodyRef))).text));
          const more = found.length === 200 ? `\n\nThere are more reactions; call list_recent_reactions with page ${page + 1}.` : "";
          return { output: text((views.join("\n\n") || "No reactions.") + more) };
        },
      });
      const innerTrend = defineTool({
        name: "list_inner_results",
        description: "List the outcomes of Inner Loop tasks from the PM's backlog.",
        parameters: obj({}),
        replay: "safe",
        execute: async () => {
          const results = await deps.innerResults();
          return { output: text(results.map((r) => `${r.key}: ${r.status} after ${r.attempts} attempt(s). ${r.note ?? ""}`).join("\n") || "No tasks yet.") };
        },
      });
      const proposeChange = defineTool({
        name: "propose_change",
        description: "Commit the changes in the formica working tree and propose them as a pull request. List every changed path.",
        parameters: obj({ title: str({ minLength: 1 }), body: str({ minLength: 1 }), paths: arr(str(), { minItems: 1 }) }),
        execute: async (args, api, ctx) => {
          const env = api.env;
          if (env === undefined) return { output: text("No sandbox"), isError: true };
          const committed = await sh(env, `git add -A && git -c user.name=formica -c user.email=formica@users.noreply.invalid commit -qm ${JSON.stringify(args.title)}`, ctx);
          if (committed.exitCode !== 0) return { output: text(`Nothing to commit: ${committed.output}`), isError: true };
          // 変更した path は、モデルの申告ではなく、土台の commit からの git の差分から取る。rename は消した path と足した path の
          // 両方として数え、守られた場所から外へ移しても見落とさない。PR には土台からのすべての commit が
          // 入るので、最後の commit だけを見ると、先に bash で commit した固定層の変更を見落とす。
          const base = ((await api.snapshot(RequestDoc, api.conversationId, ctx))?.data.base as { sha?: string } | undefined)?.sha;
          if (base === undefined || !/^[0-9a-f]{40}$/.test(base)) return { output: text("The base of formica is unknown; nothing was proposed."), isError: true };
          const diff = await sh(env, `git diff --no-renames --name-only ${base} HEAD`, ctx);
          if (diff.exitCode !== 0) return { output: text(`Could not diff against the base: ${diff.output}`), isError: true };
          const changed = diff.output.split("\n").filter((p) => p !== "");
          const snapshot = await snapshotWorktree(env, deps.objects, { workdir: env.cwd, prefix: `bundles/${session.sessionId}` }, ctx);
          await api.commit(async (tx) => {
            (await tx.doc(MetaDoc)).changes.push({ at: api.now(), sha: snapshot.sha, base, bundleKey: snapshot.bundleKey, title: args.title, body: args.body, paths: changed });
          }, ctx);
          return { output: text(`Proposed ${snapshot.sha.slice(0, 12)} touching ${changed.length} file(s).`) };
        },
      });

      // 週の予算は、review の子の会話も含めた session 全体の費用で数える。根の会話だけを数えると、review を繰り返して上限を越えられる。
      const harnessRef: { current?: OpenedRole["harness"] } = {};
      const sessionTotal = async (ctx: Context) => {
        const usage = await harnessRef.current?.usage(ctx);
        let sum = 0;
        for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) for (const entry of Object.values(bucket)) sum += (entry as { cost?: { total?: number } }).cost?.total ?? 0;
        return sum;
      };
      const abandonWeek = async (at: number) => {
        for (const id of [`meta-${at}-new`, `meta-${at}-old`]) await deps.evaluations.abandon?.(id);
      };
      const Weekly = withRetries(defineTask<null, WeeklyState, null>({
        name: "formica.meta-weekly",
        version: 1,
        initial: () => ({ phase: "wait" }),
        phases: {
          wait: async (_task, runtime, ctx) => {
            const schedule = deps.rules().schedule;
            const at = nextWeekday(runtime.now(), schedule.metaWeekday, schedule.outerHourUtc);
            await runtime.sleepUntil(at, { phase: "base", at }, ctx);
          },
          base: async (task, runtime, ctx) => {
            if (task.state.checkpoint.phase !== "base") return;
            const at = task.state.checkpoint.at;
            if (isStopped(deps.rules(), "meta") || isStopped(deps.rules(), "inner")) return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            // formica の main を、Meta の App で取る。取れなければ、理由を残して次の週を待つ。
            const base = await fetchBranch(identity.git, deps.objects, deps.formicaRepo, "main", "meta").catch(() => undefined);
            await runtime.memo(`base-${at}`, base === undefined ? null : base, ctx);
            await runtime.commit(() => ({ status: "running", checkpoint: { phase: "ask", at } }), ctx);
          },
          ask: async (task, runtime, ctx) => {
            if (task.state.checkpoint.phase !== "ask") return;
            const at = task.state.checkpoint.at;
            // 土台を取るあいだに止められたら、改善の会話を始めない。
            if (isStopped(deps.rules(), "meta") || isStopped(deps.rules(), "inner")) return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            const base = (await runtime.memo<{ sha: string; bundleKey: string } | null>(`base-${at}`, ctx)) ?? undefined;
            // 土台が取れなかった週は、会話を回しても propose_change が土台を知らないとして拒まれ、費用がまるごと無駄になる。理由を
            // 残して次の週を待つ。
            if (typeof base?.sha !== "string" || !/^[0-9a-f]{40}$/.test(base.sha)) {
              return void (await runtime.commit(async (tx) => {
                (await tx.doc(MetaDoc)).decisions.push({ at, sha: "", allow: false, reasons: ["the base of formica could not be fetched, so no improvement was asked for"] });
                return { status: "running", checkpoint: { phase: "wait" } };
              }, ctx));
            }
            // 先週の sandbox を捨て、この週の土台から作り直させる。Meta の sandbox は一つの key で使い回すので、残すと断られた候補の
            // commit が作業ツリーに残る。土台がその commit の祖先なら作業ツリーは戻されず、この週の候補もその上に積まれて、同じ
            // 理由で毎週断られる。
            await deps.router.release(session.sessionId);
            // formica 自身の rig は rigs/formica.json に置き、sandbox を作るときの setup にだけ使う。Meta は rig の確かめを harness の
            // 道具で流さず、モデルが bash で流すので、固定層の playbook の file は置かない。check-fixed-layer は、この rig に file を
            // 名指させない。
            const rig = (await deps.fixed?.get("rigs/formica.json")) === undefined ? undefined : await loadRig(deps.fixed, deps.formicaRepo, "rigs/formica.json");
            const root = await runtime.conversation(runtime.conversationId, ctx);
            const startCost = await sessionTotal(ctx);
            await runtime.commit(async (tx) => {
              (await tx.doc(MetaDoc)).weekStartCost = startCost;
              await root?.submit(tx, {
                type: "input",
                content: "Weekly improvement: read the Outer Loop's history and the Inner Loop's trend, improve formica's code in the sandbox, run its checks, and call propose_change.",
                requestId: `meta:${at}`,
                notify: { taskId: task.id, key: `week-${at}` },
              });
              const data = (await tx.doc(RequestDoc, runtime.conversationId)).data;
              data.base = base;
              if (rig !== undefined) data.rig = rig as never;
              return { status: "sleeping", signals: [SubmissionSettled.key(`week-${at}`)], checkpoint: { phase: "publish", at } };
            }, ctx);
          },
          publish: async (task, runtime, ctx) => {
            if (task.state.checkpoint.phase !== "publish") return;
            // 停止スイッチが入ったら、PR、評価、merge のどれも始めず、次の週を待つ。
            if (isStopped(deps.rules(), "meta") || isStopped(deps.rules(), "inner")) return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            const at = task.state.checkpoint.at;
            const change = ((await runtime.snapshot(MetaDoc, ctx))?.changes ?? []).filter((c) => c.at >= at).at(-1);
            if (change === undefined) return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            // 候補は Meta の App で formica/ の branch に push し、PR を出して auto-merge を設定する。merge するのは、CI と採点する
            // Job の決定の commit status がそろったときの GitHub で、Meta ではない。
            const branch = `formica/meta-${at}`;
            assertOutput(deps, "meta", "github_push", deps.formicaRepo);
            assertOutput(deps, "meta", "github_create_pr", deps.formicaRepo);
            await pushBundle(identity.git, deps.objects, { repo: deps.formicaRepo, bundleKey: change.bundleKey, sha: change.sha, branch });
            const owner = deps.formicaRepo.split("/")[0]!;
            const open = (await identity.github.listPullRequests(deps.formicaRepo, `${owner}:${branch}`))[0];
            const number = open?.number ?? (await identity.github.createPullRequest(deps.formicaRepo, { title: change.title, head: branch, base: "main", body: change.body })).number;
            const pr = await identity.github.getPullRequest(deps.formicaRepo, number);
            if (pr.node_id !== undefined && (pr.auto_merge === null || pr.auto_merge === undefined)) await identity.github.enableAutoMerge(pr.node_id);
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(MetaDoc);
              doc.pulls = { ...(doc.pulls ?? {}), [String(at)]: number };
              return { status: "running", checkpoint: { phase: "ci", at, deadline: runtime.now() + 2 * 60 * 60 * 1000 } };
            }, ctx);
          },
          ci: async (task, runtime, ctx) => {
            if (task.state.checkpoint.phase !== "ci") return;
            const { at, deadline } = task.state.checkpoint;
            const change = ((await runtime.snapshot(MetaDoc, ctx))?.changes ?? []).filter((c) => c.at >= at).at(-1)!;
            const result = await ciConclusion(identity.github, deps.formicaRepo, change.sha, deps.rules().ci.apps);
            if (result === "pending" && runtime.now() < deadline) return void (await runtime.sleepUntil(runtime.now() + POLL_MS, { phase: "ci", at, deadline }, ctx));
            await runtime.memo(`ci-${at}`, result, ctx);
            await runtime.commit(() => ({ status: "running", checkpoint: { phase: "replay", at } }), ctx);
          },
          replay: async (task, runtime, ctx) => {
            if (task.state.checkpoint.phase !== "replay") return;
            // 停止スイッチが入ったら、PR、評価、merge のどれも始めず、次の週を待つ。
            // 評価の中の formica と採点する Job も本番の固定層の決まりで動くので、Inner Loop が止まっている間の再生は中身が無い。
            if (isStopped(deps.rules(), "meta") || isStopped(deps.rules(), "inner")) {
              // 始めたその週の再生は、結果を読まないので消す。残すと候補の formica がお金を使い続け、評価の印が Outer を待たせる。
              await abandonWeek(task.state.checkpoint.at);
              return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            }
            const at = task.state.checkpoint.at;
            // CI が通らなかった候補は、採点する Job が採ると決めても ruleset が merge させない。一週間分の再生を二回払う前に
            // 止め、理由を残して次の週を待つ。CI の結果が来なかったときも同じにする。
            const ci = await runtime.memo<string>(`ci-${at}`, ctx);
            if (ci !== "success") {
              const proposed = ((await runtime.snapshot(MetaDoc, ctx))?.changes ?? []).filter((c) => c.at >= at).at(-1);
              const reason = ci === "pending" || ci === undefined ? "the pull request did not get a CI result in time, so the change was not replayed" : `CI did not pass (${ci}), so the change was not replayed`;
              const pr = (await runtime.snapshot(MetaDoc, ctx))?.pulls?.[String(at)];
              if (pr !== undefined && outputRefusal(deps, "meta", "github_comment", deps.formicaRepo) === undefined) await commentOnce(identity.github, deps.formicaRepo, pr, `Not merged automatically:\n- ${reason}`, `meta-ci:${at}`, identity.login);
              return void (await runtime.commit(async (tx) => {
                (await tx.doc(MetaDoc)).decisions.push({ at, sha: proposed?.sha ?? "", allow: false, reasons: [reason] });
                return { status: "running", checkpoint: { phase: "wait" } };
              }, ctx));
            }
            const budget = deps.rules().budgets.benchmark.maxCostUsd;
            const range = { from: new Date(at - 7 * DAY).toISOString(), to: new Date(at).toISOString() };
            // 同じ一週間のイベントを、同じ予算で新旧の formica に流し直す。今の版を先に流し終えてから候補を流すので、
            // 候補のコードが同じ時に走る今の版の再生を邪魔して、相手の点を下げることはできない。
            // 今の版は、候補の土台の commit のソースで流す。ジョブのイメージは main から作り直されているとは限らず、イメージで流すと、
            // 人が main に入れた別の改善も候補の手柄に数え、変えた path は土台から数えるので、小さな変更が大きな改善として採られる。
            const base = (await runtime.memo<{ sha: string; bundleKey: string } | null>(`base-${at}`, ctx)) ?? undefined;
            try {
              await deps.evaluations.startReplay(`meta-${at}-old`, { ref: "current", ...(base === undefined ? {} : { source: { sha: base.sha, bundleKey: base.bundleKey } }), ...range, budget });
            } catch (error) {
              if (error instanceof EvaluationBusy) return void (await runtime.sleepUntil(runtime.now() + POLL_MS, { phase: "replay", at }, ctx));
              throw error;
            }
            await runtime.sleepUntil(runtime.now() + POLL_MS, { phase: "decide", at }, ctx);
          },
          decide: async (task, runtime, ctx) => {
            if (task.state.checkpoint.phase !== "decide") return;
            // 停止スイッチが入ったら、PR、評価、merge のどれも始めず、次の週を待つ。
            // 評価の中の formica と採点する Job も本番の固定層の決まりで動くので、Inner Loop が止まっている間の再生は中身が無い。
            if (isStopped(deps.rules(), "meta") || isStopped(deps.rules(), "inner")) {
              // 始めたその週の再生は、結果を読まないので消す。残すと候補の formica がお金を使い続け、評価の印が Outer を待たせる。
              await abandonWeek(task.state.checkpoint.at);
              return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            }
            const at = task.state.checkpoint.at;
            const old = await deps.evaluations.replayResult(`meta-${at}-old`);
            if (old === undefined) return void (await runtime.sleepUntil(runtime.now() + POLL_MS, { phase: "decide", at }, ctx));
            // 比べる今の版の再生が失敗したら、候補を流しても採れない。一週間分の再生を払わずに、理由を残して次の週を待つ。
            if (old === "failed" && (await runtime.memo<boolean>(`new-started-${at}`, ctx)) === undefined) {
              const proposed = ((await runtime.snapshot(MetaDoc, ctx))?.changes ?? []).filter((c) => c.at >= at).at(-1);
              return void (await runtime.commit(async (tx) => {
                (await tx.doc(MetaDoc)).decisions.push({ at, sha: proposed?.sha ?? "", allow: false, reasons: ["the replay of the current formica failed, so the candidate was not replayed"] });
                return { status: "running", checkpoint: { phase: "wait" } };
              }, ctx));
            }
            if ((await runtime.memo<boolean>(`new-started-${at}`, ctx)) === undefined) {
              const proposed = ((await runtime.snapshot(MetaDoc, ctx))?.changes ?? []).filter((c) => c.at >= at).at(-1)!;
              const budget = deps.rules().budgets.benchmark.maxCostUsd;
              const range = { from: new Date(at - 7 * DAY).toISOString(), to: new Date(at).toISOString() };
              // 採否は、候補の再生を採点する固定層の Job が、今の版の点と自分で数えた変更の path から決める。
              try {
                await deps.evaluations.startReplay(`meta-${at}-new`, {
                  candidate: { sha: proposed.sha, bundleKey: proposed.bundleKey, base: proposed.base, against: `meta-${at}-old` },
                  ...range,
                  budget,
                });
              } catch (error) {
                // 候補はほかの評価が一つも走っていないときにだけ流す。
                if (error instanceof EvaluationBusy) return void (await runtime.sleepUntil(runtime.now() + POLL_MS, { phase: "decide", at }, ctx));
                throw error;
              }
              await runtime.memo(`new-started-${at}`, true, ctx);
            }
            const judged = await deps.evaluations.metaDecision(`meta-${at}-new`);
            if (judged === undefined) return void (await runtime.sleepUntil(runtime.now() + POLL_MS, { phase: "decide", at }, ctx));
            const change = ((await runtime.snapshot(MetaDoc, ctx))?.changes ?? []).filter((c) => c.at >= at).at(-1)!;
            const pr = (await runtime.snapshot(MetaDoc, ctx))?.pulls?.[String(at)];
            // Meta は自分で採否を決めない。採点する Job が、決定を commit status として PR に残し、ruleset はそれを merge の条件にする。
            const decision =
              judged === "failed" || judged.sha !== change.sha
                ? { allow: false, reasons: [judged === "failed" ? "the evaluation failed" : "the decision is about another commit"] }
                : { allow: judged.allow, reasons: [...judged.reasons] };
            await runtime.commit(async (tx) => {
              (await tx.doc(MetaDoc)).decisions.push({ at, sha: change.sha, allow: decision.allow, reasons: [...decision.reasons] });
              return undefined;
            }, ctx);
            if (!decision.allow && pr !== undefined && outputRefusal(deps, "meta", "github_comment", deps.formicaRepo) === undefined) {
              // 採らなかった理由を PR に残す。固定層の schema に触る変更は、Code Owner の人間のレビューを待つ。
              await commentOnce(identity.github, deps.formicaRepo, pr, `Not merged automatically:\n${decision.reasons.map((r) => `- ${r}`).join("\n")}`, `meta-decision:${at}`, identity.login);
            }
            await runtime.commit(() => ({ status: "running", checkpoint: { phase: decision.allow ? "merged" : "wait", at } }), ctx);
          },
          merged: async (task, runtime, ctx) => {
            if (task.state.checkpoint.phase !== "merged") return;
            // 採っても、GitHub が merge し、instance の CD が新しいイメージを作り、operator が Deployment を入れ替えて初めて改善が
            // 効く。ここで改善を知らせると、PM は待たせた Issue を古い builder で作り直し、改善された harness で作り直す一度きりの
            // 機会を失う。知らせは新しいイメージが動いてから送る。その CD はまだ無いので、いまは送らない。
            await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx);
          },
        },
        abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
      }), {
        // 毎日や毎週の task が投げても、その回だけを諦めて次の回を待つ。faulted で終わると、次の回が二度と来ない。
        giveUp: async (task, runtime, _error, ctx) => {
          const checkpoint = task.state.checkpoint;
          if (checkpoint.phase === "replay" || checkpoint.phase === "decide") await abandonWeek(checkpoint.at);
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx);
        },
        ...(deps.log === undefined ? {} : { log: deps.log }),
      });

      const opened = await openRole(
        session,
        deps,
        {
          role: "meta",
          loop: "meta",
          defaultMode: "heavy",
          tasks: [Weekly],
          extensions: [
            CodingExtension,
            createTodoExtension(deps.extensionSettings?.todo),
            ProvisionExtension,
            createReviewExtension(deps.smallModel === undefined ? {} : { model: deps.smallModel }),
            githubExtension(deps, "meta", []),
            defineExtension({ name: "formica.meta", tools: [configHistory, innerTrend, reactions, proposeChange] }),
            createContextExtension({ contextWindow: deps.contextWindow ?? 200_000 }),
          ],
          maxTurns: 200,
        },
        context,
      );
      harnessRef.current = opened.harness;
      await opened.harness.commit(async (tx) => {
        const { items } = await tx.scanTasks({ kind: Weekly.definition.name }, 1);
        if (items.length === 0) await tx.createTask(Weekly, null, { ownership: { kind: "conversation" }, conversationId: opened.root.id, background: true });
      }, context);
      // Meta の改善役の予算は固定層にあり、一週間の改善ごとの上限になる。Outer と同じく、その週に始めた時点からの差分と比べ、
      // 超えたらその週の改善の会話だけを止める。
      const overBudget = async (ctx: Context) => {
        const start = (await opened.harness.snapshot(MetaDoc, ctx))?.weekStartCost ?? 0;
        return Math.max(0, (await sessionTotal(ctx)) - start) > deps.rules().budgets.meta.maxCostUsd;
      };
      return asSession(opened, {
        refresh: async (ctx) => {
          await opened.refresh(ctx);
          if (await overBudget(ctx)) await opened.root.abort(ctx);
        },
      });
    },
  };
}
