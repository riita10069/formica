import { taskPrefix } from "../holdout.ts";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineTask, type ConversationId, type TaskRuntime } from "@earendil-works/pi-durable";
import { isStopped, textOf, type CandidateKind, type FixedLayerRules, type RigManifest } from "@formica/core";
import { abortOwnedSessions, ownedCost, readRemote, sendRemote, type RemoteRequest, type SessionServices } from "../remote.ts";
import { withRetries } from "../phases.ts";
import { RemoteSettled } from "../signals.ts";
import { BacklogDoc } from "./backlog.ts";
import type { RoleDeps } from "./common.ts";
import type { PlanItem } from "./planner.ts";

export type InnerLoopInput = {
  key: string;
  kind: CandidateKind;
  title: string;
  repo: string;
  issue?: number;
  thread?: { channel: string; ts: string };
  /** 項目のもとになった障害。triage が Sentry と alarm をまとめた項目なら両方。 */
  incidents?: string[];
  specKey: string;
  rig: RigManifest;
  attempt: number;
  pmConversation: number;
};

type Snapshot = { sha: string; bundleKey: string };

/**
 * 進み具合。phase のほかに、plan の位置、builder の回数、judge の回数、使ったお金、最後に通った作業ツリーを持つ。
 * どれも checkpoint に入るので、PM の Pod が落ちても続きから再開する。
 */
type Progress = {
  index: number;
  builds: number;
  failures: number;
  rounds: number;
  cost: number;
  base?: Snapshot;
  last?: Snapshot;
  scenarioPrefix?: string;
  satisfaction?: number;
  pr?: number;
  report?: string;
  outcome?: "merged" | "reported" | "returned";
  reason?: string;
  /** 固定層の停止スイッチで戻した。失敗ではないので、backlog の項目を流し直せる形に戻す。 */
  stopped?: boolean;
};

type State =
  | ({ phase: "base" } & Progress)
  | ({ phase: "qa" } & Progress)
  | ({ phase: "plan" } & Progress)
  | ({ phase: "build" } & Progress)
  | ({ phase: "built" } & Progress)
  | ({ phase: "judge" } & Progress)
  | ({ phase: "judged" } & Progress)
  | ({ phase: "publish" } & Progress)
  | ({ phase: "published" } & Progress)
  | ({ phase: "report" } & Progress);

/** task の plan。task の document に置き、judge の講評は ここに項目として足す。 */
export const PlanDoc = defineDoc<{ items: PlanItem[] }>({
  kind: "formica.plan",
  version: 1,
  scope: "task",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

export type InnerLoopResult = { outcome: "merged" | "reported" | "returned"; reason?: string; pr?: number; satisfaction?: number };

/**
 * task を PM に戻す理由。止める条件は固定層の予算と回数の上限と停止スイッチだけで、モデルには決めさせない。
 * どれにも当たらなければ undefined を返し、ループは続く。
 */
export function overBudget(rules: FixedLayerRules, progress: { readonly cost: number; readonly builds: number; readonly rounds: number }): string | undefined {
  const budget = rules.budgets.task;
  if (progress.cost > budget.maxCostUsd) return `the task spent ${progress.cost.toFixed(2)} USD, over its budget of ${budget.maxCostUsd} USD`;
  if (progress.builds >= budget.maxBuilderRuns) return `the builder ran ${progress.builds} times, the limit is ${budget.maxBuilderRuns}`;
  if (progress.rounds > budget.maxJudgeRounds) return `the judge was asked ${progress.rounds} times, the limit is ${budget.maxJudgeRounds}`;
  if (isStopped(rules, "inner")) return "the Inner Loop was stopped by the fixed layer";
  return undefined;
}

/**
 * task が終わったあとの backlog の項目の状態。停止スイッチで戻した項目は失敗ではないので、spec があれば spec から、無ければ
 * 初めから、外したあとで流し直せるようにする。失敗にすると流し直しを拒まれ、分け直すと元の Issue とスレッドを失う。
 */
export function statusAfterTask(
  item: { readonly specKey?: string; readonly status?: string },
  outcome: "merged" | "reported" | "returned",
  stopped: boolean,
): "spec" | "new" | "failed" | "done" | "waiting-harness" {
  // 走っている間に人間が PR を閉じた項目は、改善された harness を待つ。失敗や完了で上書きすると、改善の知らせで開き直されない。
  if (item.status === "waiting-harness") return "waiting-harness";
  if (stopped) return item.specKey !== undefined ? "spec" : "new";
  return outcome === "returned" ? "failed" : "done";
}

/** 連続してこれだけ build が通らなければ、plan が古くなったとみなして PM に戻す。 */
export const MAX_CONSECUTIVE_FAILURES = 3;

/** 依頼の返事を待つ上限。publisher が CI を待つ二時間と、builder の長い run より長くする。 */
export const ASK_TIMEOUT_MS = 6 * 3_600_000;

/**
 * builder の run の結果から次の進み具合を決める。通れば plan の次の一件に進み、通らなければ同じ一件をやり直す。
 * 何回続けても plan が進まなければ replan に理由を入れて返し、PM が plan を作り直すか task を分け直す。
 */
export function afterBuild<P extends { builds: number; cost: number; index: number; failures: number; last?: Snapshot }>(
  progress: P,
  result: Record<string, JsonValue | undefined>,
): { progress: P; replan?: string } {
  const next: P = { ...progress, builds: progress.builds + 1, cost: Math.max(progress.cost, Number(result.cost ?? 0)) };
  if (result.status === "done" && typeof result.sha === "string" && typeof result.bundleKey === "string") {
    return { progress: { ...next, index: next.index + 1, failures: 0, last: { sha: result.sha, bundleKey: result.bundleKey } } };
  }
  const failures = next.failures + 1;
  if (failures >= MAX_CONSECUTIVE_FAILURES) return { progress: next, replan: `the plan stopped making progress at item ${next.index + 1}` };
  return { progress: { ...next, failures } };
}

/**
 * Inner Loop の task。PM の spec を planner が手順に分け、builder が一件ずつ sandbox で実装し、judge が新しい sandbox で
 * scenario を流し、閾値を超えたら publisher が merge する。judge は講評だけを返し、scenario の文面は渡さない。
 * 各段は別の役割の session に依頼し、返事の signal で眠るので、待つ間は Pod も sandbox も持たない。この task が持つ session は、
 * task を止めればまとめて止まる。止める条件は task の予算と回数の上限だけで、超えたら PM に戻す。
 */
export function createInnerLoopTask(deps: RoleDeps, owner: SessionServices) {
  const services = () => owner;
  const session = (role: string, taskId: number, suffix = "") => `${role}-${owner.sessionId}-${taskId}${suffix}`;

  type Runtime = TaskRuntime<InnerLoopInput, State, InnerLoopResult, object>;
  // 依頼の返事は期限つきで待つ。builder の一回の run のターンの上限は Meta が自動で merge できる builder.ts の側にあるので、
  // 返事が来ないまま眠り続けると、PM が数える回数も増えず、項目は running のまま WIP の枠を占め、費用にも上限が無くなる。
  const ask = async (runtime: Runtime, taskId: number, request: Omit<RemoteRequest, "key"> & { key: string }, next: State, context: Context) => {
    await sendRemote(services(), taskId, request);
    await runtime.commit(() => ({ status: "sleeping", signals: [RemoteSettled.key(request.key)], until: runtime.now() + ASK_TIMEOUT_MS, checkpoint: next }), context);
  };
  // 期限までに返事が来なかったら、配下の session を止めて PM に戻す。
  const timedOut = async (runtime: Runtime, task: { readonly id: number }, progress: Progress, key: string, what: string, context: Context) => {
    if ((await readRemote(runtime, key, context)) !== undefined) return false;
    await abortOwnedSessions(services(), task.id, `${what} did not answer in time`);
    await giveBack(runtime, progress, `${what} did not answer within ${ASK_TIMEOUT_MS / 3_600_000} hours`, context);
    return true;
  };
  const go = (runtime: Runtime, next: State, context: Context) => runtime.commit(() => ({ status: "running", checkpoint: next }), context);
  // 停止スイッチが入っている間に戻した task は、QA が guard に拒まれて何も書けなかったときのように、理由が停止に見えなくても
  // 停止で戻したものとして扱う。失敗にすると、外したあとで元の Issue に戻れない。
  const giveBack = (runtime: Runtime, progress: Progress, reason: string, context: Context) =>
    go(runtime, { ...progress, phase: "report", outcome: "returned", reason, ...(isStopped(deps.rules(), "inner") ? { stopped: true } : {}) }, context);
  // モデルを呼ぶ段の初めに停止を確かめ、止まっていれば何も頼まずに戻す。
  const stoppedNow = () => (isStopped(deps.rules(), "inner") ? "the Inner Loop was stopped by the fixed layer" : undefined);
  // 人間が PR を閉じた項目は、PM の backlog で改善を待つ印が付く。それを見たら、直し続けたり同じ branch で PR を出し直したり
  // せずに戻す。
  // 項目がこの task のものでなくなっていれば、改善のあとで同じ鍵に新しい task が流れている。古い task は閉じられたものとして戻る。
  const closedByHuman = async (runtime: Runtime, task: { readonly id: number; readonly input: InnerLoopInput }, context: Context) => {
    const item = ((await runtime.snapshot(BacklogDoc, task.input.pmConversation as ConversationId, context))?.items ?? []).find((i) => i.key === task.input.key);
    return item === undefined || item.taskId !== task.id || item.status === "waiting-harness";
  };

  const withinBudget = (progress: Progress): string | undefined => overBudget(deps.rules(), progress);
  const taskCost = (taskId: number) => ownedCost(owner, taskId);

  const spec = async (key: string) => textOf(await deps.objects.get(key)) ?? "";

  return withRetries(defineTask<InnerLoopInput, State, InnerLoopResult>({
    name: "formica.inner-loop",
    version: 1,
    initial: () => ({ phase: "base", index: 0, builds: 0, failures: 0, rounds: 0, cost: 0 }),
    phases: {
      base: async (task, runtime, context) => {
        const { phase: _phase, ...progress } = task.state.checkpoint;
        const stop = stoppedNow();
        if (stop !== undefined) return giveBack(runtime, progress, stop, context);
        await ask(
          runtime,
          task.id,
          {
            role: "publisher",
            sessionId: session("publisher", task.id),
            requestId: `base:${task.id}`,
            key: "base",
            content: `Fetch the base of ${task.input.repo}`,
            data: { op: "base", repo: task.input.repo, branch: "main" },
          },
          { ...progress, phase: "qa" },
          context,
        );
      },
      qa: async (task, runtime, context) => {
        const { phase: _phase, ...progress } = task.state.checkpoint;
        const stop = stoppedNow();
        if (stop !== undefined) return giveBack(runtime, progress, stop, context);
        const base = (await readRemote(runtime, "base", context))?.result as Snapshot | undefined;
        if (base?.sha === undefined) return giveBack(runtime, progress, "the base of the repository could not be fetched", context);
        const prefix = taskPrefix(task.input.repo, task.input.key);
        const vision = textOf(await deps.fixed?.get("vision.md")) ?? "";
        // QA は spec と vision から scenario を書く。PM は scenario を読まず、builder も planner も holdout を読めない。
        await ask(
          runtime,
          task.id,
          {
            role: "qa",
            sessionId: session("qa", task.id),
            requestId: `qa:${task.id}`,
            key: "qa",
            content: `Write acceptance scenarios and step definitions for this spec.\n\nRig probes: ${task.input.rig.probes.map((p) => p.name).join(", ")}\n\n# Vision\n${vision}\n\n# Spec\n${await spec(task.input.specKey)}`,
            data: { scenarioPrefix: prefix, rig: task.input.rig as never },
          },
          { ...progress, phase: "plan", base, scenarioPrefix: prefix },
          context,
        );
      },
      plan: async (task, runtime, context) => {
        const { phase: _phase, ...progress } = task.state.checkpoint;
        const stop = stoppedNow();
        if (stop !== undefined) return giveBack(runtime, progress, stop, context);
        if (await timedOut(runtime, task, progress, "qa", "QA", context)) return;
        const qa = await readRemote(runtime, "qa", context);
        if (Number(qa?.result?.scenarios ?? 0) === 0) return giveBack(runtime, progress, "QA wrote no scenarios", context);
        const constitution = textOf(await deps.fixed?.get("constitution.md")) ?? "";
        await ask(
          runtime,
          task.id,
          {
            role: "planner",
            sessionId: session("planner", task.id),
            requestId: `plan:${task.id}`,
            key: "plan",
            content: `Plan this ${task.input.kind} for ${task.input.repo}.\n\n# Constitution\n${constitution}\n\n# Spec\n${await spec(task.input.specKey)}`,
            data: { base: progress.base as never, repo: task.input.repo },
          },
          { ...progress, phase: "build" },
          context,
        );
      },
      build: async (task, runtime, context) => {
        const { phase: _phase, ...progress } = task.state.checkpoint;
        if (await closedByHuman(runtime, task, context)) return giveBack(runtime, progress, "its pull request was closed by a person", context);
        let items = (await runtime.snapshot(PlanDoc, task.id, context))?.items ?? [];
        if (items.length === 0) {
          const planKey = (await readRemote(runtime, "plan", context))?.result?.planKey;
          const loaded = typeof planKey === "string" ? (JSON.parse(textOf(await deps.objects.get(planKey)) ?? "[]") as PlanItem[]) : [];
          if (loaded.length === 0) return giveBack(runtime, progress, "the planner wrote no plan", context);
          await runtime.commit(async (tx) => {
            (await tx.doc(PlanDoc, task.id)).items = loaded;
            return undefined;
          }, context);
          items = loaded;
        }
        const spent = { ...progress, cost: Math.max(progress.cost, await taskCost(task.id)) };
        const refusal = withinBudget(spent);
        if (refusal !== undefined) return giveBack(runtime, spent, refusal, context);
        if (progress.index >= items.length) return go(runtime, { ...progress, phase: "judge" }, context);
        const item = items[progress.index]!;
        const done = items.slice(0, progress.index).map((i) => `- done: ${i.title}`).join("\n");
        const rest = items.slice(progress.index + 1).map((i) => `- later: ${i.title}`).join("\n");
        // Ralph の一件ごとの run は、前の run の覚え書きだけを持つ新しい context で始める。
        const handoff = `You are implementing ${task.input.title} in ${task.input.repo}, one plan item per run.\n${done}\n${rest}\nUse recall for what earlier runs learned.`;
        await ask(
          runtime,
          task.id,
          {
            role: "builder",
            sessionId: session("builder", task.id),
            requestId: `build:${task.id}:${progress.builds}`,
            key: `build-${progress.builds}`,
            handoff,
            content: `Implement this plan item, then finish.\n\n## ${item.title}\n\n${item.detail}`,
            data: { rig: task.input.rig as never, base: progress.base as never, item: item as never, repo: task.input.repo },
          },
          { ...progress, phase: "built" },
          context,
        );
      },
      built: async (task, runtime, context) => {
        const { phase: _phase, ...progress } = task.state.checkpoint;
        if (await timedOut(runtime, task, progress, `build-${progress.builds}`, "the builder", context)) return;
        const reply = await readRemote(runtime, `build-${progress.builds}`, context);
        const result = reply?.result ?? {};
        const step = afterBuild(progress, result);
        if (step.replan !== undefined) return giveBack(runtime, step.progress, step.replan, context);
        return go(runtime, { ...step.progress, phase: "build" }, context);
      },
      judge: async (task, runtime, context) => {
        const { phase: _phase, ...progress } = task.state.checkpoint;
        const stop = stoppedNow();
        if (stop !== undefined) return giveBack(runtime, progress, stop, context);
        const build = progress.last ?? progress.base;
        if (build === undefined) return giveBack(runtime, progress, "nothing was built", context);
        if (task.input.kind === "investigation") return go(runtime, { ...progress, phase: "report", outcome: "reported" }, context);
        const round = progress.rounds + 1;
        // judge は毎回新しい session と新しい sandbox で採点する。
        await ask(
          runtime,
          task.id,
          {
            role: "judge",
            sessionId: session("judge", task.id, `-${round}`),
            requestId: `judge:${task.id}:${round}`,
            key: `judge-${round}`,
            content: "Evaluate this build against the scenarios.",
            data: { rig: task.input.rig as never, base: build as never, scenarioPrefix: progress.scenarioPrefix ?? "", incidents: (task.input.incidents ?? []) as never },
          },
          { ...progress, phase: "judged", rounds: round },
          context,
        );
      },
      judged: async (task, runtime, context) => {
        const { phase: _phase, ...progress } = task.state.checkpoint;
        if (await timedOut(runtime, task, progress, `judge-${progress.rounds}`, "the judge", context)) return;
        const result = (await readRemote(runtime, `judge-${progress.rounds}`, context))?.result ?? {};
        const satisfaction = Number(result.satisfaction ?? 0);
        if (satisfaction >= deps.rules().judge.threshold) return go(runtime, { ...progress, phase: "publish", satisfaction }, context);
        if (progress.rounds >= deps.rules().budgets.task.maxJudgeRounds) {
          return giveBack(runtime, { ...progress, satisfaction }, `satisfaction stayed at ${satisfaction.toFixed(2)} after ${progress.rounds} rounds`, context);
        }
        // 届かなければ講評を plan に足して戻る。講評には scenario の文面が入っていない。
        const critique = typeof result.critique === "string" && result.critique !== "" ? result.critique : "The build did not satisfy the acceptance scenarios.";
        await runtime.commit(async (tx) => {
          (await tx.doc(PlanDoc, task.id)).items.push({ title: `Address the judge's critique (round ${progress.rounds})`, detail: critique });
          return { status: "running", checkpoint: { ...progress, phase: "build", satisfaction } };
        }, context);
      },
      publish: async (task, runtime, context) => {
        const { phase: _phase, ...progress } = task.state.checkpoint;
        if (await closedByHuman(runtime, task, context)) return giveBack(runtime, progress, "its pull request was closed by a person", context);
        const build = progress.last!;
        await ask(
          runtime,
          task.id,
          {
            role: "publisher",
            sessionId: session("publisher", task.id),
            requestId: `publish:${task.id}:${progress.rounds}`,
            key: `publish-${progress.rounds}`,
            content: "Publish the build",
            data: {
              op: "publish",
              repo: task.input.repo,
              bundleKey: build.bundleKey,
              sha: build.sha,
              branch: `formica/${task.input.key.replace(/[^\w.-]+/g, "-")}`,
              title: task.input.title,
              body: `Satisfaction ${(progress.satisfaction ?? 0).toFixed(2)} on the acceptance scenarios.`,
              ...(task.input.issue === undefined ? {} : { issue: task.input.issue }),
            },
          },
          { ...progress, phase: "published" },
          context,
        );
      },
      published: async (task, runtime, context) => {
        const { phase: _phase, ...progress } = task.state.checkpoint;
        if (await timedOut(runtime, task, progress, `publish-${progress.rounds}`, "the publisher", context)) return;
        const result = (await readRemote(runtime, `publish-${progress.rounds}`, context))?.result ?? {};
        const pr = typeof result.pr === "number" ? result.pr : undefined;
        if (result.merged === true) return go(runtime, { ...progress, phase: "report", outcome: "merged", ...(pr === undefined ? {} : { pr }) }, context);
        if (result.ci === "failure" && progress.rounds < deps.rules().budgets.task.maxJudgeRounds) {
          await runtime.commit(async (tx) => {
            (await tx.doc(PlanDoc, task.id)).items.push({ title: "Make CI pass", detail: `CI failed on pull request #${pr ?? "?"}. Run the checks and fix the failures.` });
            return { status: "running", checkpoint: { ...progress, phase: "build", ...(pr === undefined ? {} : { pr }) } };
          }, context);
          return;
        }
        return giveBack(runtime, { ...progress, ...(pr === undefined ? {} : { pr }) }, "the pull request could not be merged", context);
      },
      report: async (task, runtime, context) => {
        const { phase: _phase, ...progress } = task.state.checkpoint;
        const outcome = progress.outcome ?? "returned";
        const summary =
          outcome === "merged"
            ? `Merged ${task.input.repo}#${progress.pr ?? "?"} for ${task.input.title} (satisfaction ${(progress.satisfaction ?? 0).toFixed(2)}).`
            : outcome === "reported"
              ? `Finished the investigation ${task.input.title}.`
              : `Returned ${task.input.title} to the PM: ${progress.reason ?? "unknown reason"}.`;
        // 停止スイッチが入っている間は Slack に書かない。この段は guard を通らないので、ここで確かめないと、止めた直後に
        // 戻した task の数だけスレッドに投稿が出る。結果は PM の backlog に残る。
        if (task.input.thread !== undefined && deps.slack !== undefined && !isStopped(deps.rules(), "inner")) {
          const decision = deps.policy().authorizeOutput({
            role: "pm",
            action: "slack_post",
            channel: task.input.thread.channel,
            involvedThread: true,
            weeklyProgress: false,
            consultation: false,
          });
          if (decision.allowed) {
            // 送る前に印を残す。送ったあと印を残す前に落ちても、やり直しで同じ返信を二度出さない。落ちたときに返信が
            // 一つ欠けることはあるが、task の結果は PM の backlog に残る。
            const posted = await runtime.memo<boolean>("slack-report", context);
            if (posted !== true) {
              await runtime.memo("slack-report", true, context);
              await deps.slack.postMessage({ channel: task.input.thread.channel, thread_ts: task.input.thread.ts, text: summary });
            }
          }
        }
        // 終わった task の planner、QA、builder、judge、publisher の session を閉じ、sandbox と作業領域を手放す。
        // 止める知らせと同じ道を通るので、受けた worker が会話を止め、sandbox を消して lease を返す。
        await abortOwnedSessions(services(), task.id, "the task finished");
        const pm = await runtime.conversation(task.input.pmConversation as ConversationId, context);
        await runtime.commit(async (tx) => {
          // task の完了で PM を起こす。同じ requestId なので、やり直しても一度しか入らない。
          await pm?.submit(tx, {
            type: "input",
            content: `Task ${task.input.key} ended: ${summary}`,
            requestId: `done:${task.id}`,
            entry: { kind: "formica.task-done", data: { key: task.input.key, outcome, reason: progress.reason ?? "" } as JsonValue },
          });
          const backlog = await tx.doc(BacklogDoc, task.input.pmConversation as ConversationId);
          const item = backlog.items.find((i) => i.key === task.input.key && i.taskId === task.id);
          if (item !== undefined) {
            item.status = statusAfterTask(item, outcome, progress.stopped === true);
            item.note = summary;
          }
          return {
            status: "terminal",
            outcome: {
              status: "completed",
              result: { outcome, ...(progress.reason === undefined ? {} : { reason: progress.reason }), ...(progress.pr === undefined ? {} : { pr: progress.pr }), ...(progress.satisfaction === undefined ? {} : { satisfaction: progress.satisfaction }) },
            },
          };
        }, context);
      },
    },
    abort: async (task, runtime, context) => {
      // task を止めれば、配下の planner、builder、judge の会話と sandbox がまとめて止まる。
      await abortOwnedSessions(services(), task.id, "the task was stopped");
      await runtime.commit(async (tx) => {
        const backlog = await tx.doc(BacklogDoc, task.input.pmConversation as ConversationId);
        const item = backlog.items.find((i) => i.key === task.input.key && i.taskId === task.id);
        if (item !== undefined && item.status !== "waiting-harness") item.status = "dropped";
        return { status: "terminal", outcome: { status: "aborted" } };
      }, context);
    },
  }), {
    // 何度やり直しても進めない task は、PM に戻す。running のまま残すと WIP の枠を占め続け、PM にも直せない。
    giveUp: async (task, runtime, error, context) => {
      const { phase, ...progress } = task.state.checkpoint;
      const reason = `the task failed in ${phase}: ${String(error).slice(0, 300)}`;
      await abortOwnedSessions(services(), task.id, reason);
      if (phase !== "report") return void (await giveBack(runtime, progress, reason, context));
      // 報告の段そのものが進めないときは、ここで backlog に戻して終える。
      await runtime.commit(async (tx) => {
        const backlog = await tx.doc(BacklogDoc, task.input.pmConversation as ConversationId);
        const item = backlog.items.find((i) => i.key === task.input.key && i.taskId === task.id);
        if (item !== undefined) {
          item.status = statusAfterTask(item, "returned", false);
          item.note = reason;
        }
        return { status: "terminal", outcome: { status: "completed", result: { outcome: "returned", reason } } };
      }, context);
    },
    ...(deps.log === undefined ? {} : { log: deps.log }),
  });
}
