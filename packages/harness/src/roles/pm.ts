import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTask, defineTool, section, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { CANDIDATE_KINDS, isStopped, parseRigManifest, textOf, type RigManifest } from "@formica/core";
import { createContextExtension } from "../extensions/context.ts";
import { sendRemote } from "../remote.ts";
import { withRetries } from "../phases.ts";
import type { RoleRuntime } from "../worker.ts";
import { BacklogDoc, CandidateDoc, itemRefs, rememberCandidate, repoChangeRefusal, specChangeRefusal, dispatchRefusal, leaksScenarios, renderSpec, summarizeSignals, applyBacklogEntry, statusChangeRefusal, SlackDoc, slackPostFacts, type BacklogItem } from "./backlog.ts";
import { asSession, openRole, type RoleDeps } from "./common.ts";
import { createInnerLoopTask } from "./inner-loop.ts";
import { nextHour, nextWeekday } from "./schedule.ts";

const text = (value: string) => [{ type: "text" as const, text: value }];

/** PM が自分で起きるための task の ID。session を開くたびに一つだけあるようにする。 */
const PmDoc = defineDoc<{ morning: number; weekly: number }>({
  kind: "formica.pm",
  version: 1,
  scope: "session",
  initial: () => ({ morning: 0, weekly: 0 }),
  checkpointWhen: () => false,
});

type Wakeup = { kind: "morning" | "weekly" };
type WakeState = { phase: "wait" } | { phase: "fire"; at: number };

/**
 * PM の役割。人間の代わりに開発を回す常駐の会話で、vision を読んで次に作る機能を決め、triage の候補と一緒に backlog に積み、
 * WIP の上限の中で Inner Loop に渡す。コードは書かず、scenario も読まない。毎朝の計画は sleepUntil で待つ task が起こし、
 * task の完了と triage の候補はどちらも requestId 付きの input として届く。
 */
export function pmRole(deps: RoleDeps): RoleRuntime {
  return {
    role: "pm",
    async open(session, context: Context) {
      const fixed = deps.fixed;
      const innerLoop = createInnerLoopTask(deps, session.services);
      const Wake = withRetries(defineTask<Wakeup, WakeState, null>({
        name: "formica.pm-wakeup",
        version: 1,
        initial: () => ({ phase: "wait" }),
        phases: {
          wait: async (task, runtime, ctx) => {
            const schedule = deps.rules().schedule;
            const at = task.input.kind === "morning" ? nextHour(runtime.now(), schedule.pmMorningHourUtc) : nextWeekday(runtime.now(), schedule.progressWeekday, schedule.pmMorningHourUtc);
            await runtime.sleepUntil(at, { phase: "fire", at }, ctx);
          },
          fire: async (task, runtime, ctx) => {
            if (task.state.checkpoint.phase !== "fire") return;
            // Inner Loop が止まっている間は、朝の計画も週の進捗も頼まない。PM の道具は停止スイッチで拒まれるので、頼んでも
            // モデルが何もできないまま回り、費用だけが掛かる。次の回を待つ。
            if (isStopped(deps.rules(), "inner")) return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            const at = task.state.checkpoint.at;
            const root = await runtime.conversation(runtime.conversationId, ctx);
            await runtime.commit(async (tx) => {
              await root?.submit(tx, {
                type: "input",
                content:
                  task.input.kind === "morning"
                    ? "Morning planning: read the vision and KPIs, review the backlog and running tasks, write specs for what comes next, and dispatch within the WIP limit."
                    : "Weekly progress: post a short summary of what was merged, what is running and what was dropped with slack_post.",
                requestId: `${task.input.kind}:${at}`,
              });
              return { status: "running", checkpoint: { phase: "wait" } };
            }, ctx);
          },
        },
        abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
      }), {
        // 毎日や毎週の task が投げても、その回だけを諦めて次の回を待つ。faulted で終わると、次の回が二度と来ない。
        giveUp: (_task, runtime, _error, ctx) => runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx),
        ...(deps.log === undefined ? {} : { log: deps.log }),
      });

      const rigFor = async (repo: string): Promise<RigManifest> => {
        const raw = textOf(await fixed?.get(`rigs/${repo.replace("/", "__")}.json`));
        if (raw === undefined) throw new Error(`No rig for ${repo} in the fixed layer`);
        return parseRigManifest(JSON.parse(raw));
      };

      const update = (api: ToolExecutionApi, ctx: Context, change: (items: BacklogItem[]) => string): Promise<string> =>
        api.commit(async (tx) => change((await tx.doc(BacklogDoc, api.conversationId)).items), ctx);

      const backlogAdd = defineTool({
        name: "backlog_add",
        description: "Add an item to the backlog: a triage candidate or a feature you chose from the vision.",
        parameters: obj({
          key: str({ minLength: 1 }),
          kind: oneOf(CANDIDATE_KINDS),
          title: str({ minLength: 1 }),
          summary: str(),
          repo: opt(str()),
        }),
        execute: async (args, api, ctx) => {
          // Issue とスレッドは、triage の候補として届いたものだけを使う。モデルは鍵で候補を指すだけ。
          const refs = itemRefs((await api.snapshot(CandidateDoc, ctx))?.refs[args.key], args.repo);
          const result = await update(api, ctx, (items) => {
            if (items.some((i) => i.key === args.key)) return `${args.key} is already in the backlog.`;
            items.push({
              key: args.key,
              kind: args.kind,
              title: args.title,
              summary: args.summary,
              status: "new",
              touches: [],
              dependsOn: [],
              attempts: 0,
              ...refs,
            });
            return `Added ${args.key}.`;
          });
          return { output: text(result) };
        },
      });

      const backlogUpdate = defineTool({
        name: "backlog_update",
        description: "Change an item's status, order dependencies, or drop or re-split a stalled item.",
        parameters: obj({
          key: str(),
          status: opt(oneOf(["new", "spec", "dropped"] as const)),
          dependsOn: opt(arr(str())),
          note: opt(str()),
        }),
        execute: async (args, api, ctx) => {
          const result = await update(api, ctx, (items) => {
            const item = items.find((i) => i.key === args.key);
            if (item === undefined) return `No item ${args.key}.`;
            const refusal = args.status === undefined ? undefined : statusChangeRefusal(item, args.status);
            if (refusal !== undefined) return refusal;
            if (args.status !== undefined) item.status = args.status;
            if (args.dependsOn !== undefined) item.dependsOn = [...args.dependsOn];
            if (args.note !== undefined) item.note = args.note;
            return `Updated ${args.key}.`;
          });
          return { output: text(result) };
        },
      });

      const writeSpec = defineTool({
        name: "write_spec",
        description: "Write the spec of a backlog item: user stories, functional requirements and success criteria, plus the paths it touches. Never acceptance scenarios.",
        parameters: obj({
          key: str(),
          userStories: arr(str(), { minItems: 1 }),
          requirements: arr(str(), { minItems: 1 }),
          successCriteria: arr(str(), { minItems: 1 }),
          touches: arr(str(), { minItems: 1 }),
          repo: str(),
        }),
        execute: async (args, api, ctx) => {
          const leak = leaksScenarios(args);
          if (leak !== undefined) return { output: text(leak), isError: true };
          const items = (await api.snapshot(BacklogDoc, api.conversationId, ctx))?.items ?? [];
          const item = items.find((i) => i.key === args.key);
          if (item === undefined) return { output: text(`No item ${args.key}.`), isError: true };
          // spec を書き換えてよいのは、まだ流していない項目だけ。走っている task の spec を上書きすると、QA と planner が別の spec
          // から作り、触る範囲を変えると重なる task を同時に流せてしまう。
          const specRefusal = specChangeRefusal(item);
          if (specRefusal !== undefined) return { output: text(specRefusal), isError: true };
          // 候補から来た項目の Issue とスレッドは、その候補のリポジトリのもの。別のリポジトリにすると、publisher が関係のない
          // リポジトリの同じ番号の Issue を閉じ、そこにコメントする。
          const refusal = repoChangeRefusal(item, args.repo);
          if (refusal !== undefined) return { output: text(refusal), isError: true };
          const specKey = `specs/${args.key.replace(/[^\w.-]+/g, "-")}-${item.attempts}.md`;
          await deps.objects.put(specKey, renderSpec(item.title, args));
          const result = await update(api, ctx, (list) => {
            const target = list.find((i) => i.key === args.key)!;
            const late = specChangeRefusal(target);
            if (late !== undefined) return late;
            target.specKey = specKey;
            target.touches = [...args.touches];
            target.repo = args.repo;
            if (target.status === "new") target.status = "spec";
            return `Wrote ${specKey}.`;
          });
          return { output: text(result) };
        },
      });

      const dispatch = defineTool({
        name: "dispatch",
        description: "Hand a specified backlog item to the Inner Loop, within the WIP limit and after what it depends on is merged.",
        parameters: obj({ key: str() }),
        execute: async (args, api, ctx) => {
          const rules = deps.rules();
          const items = (await api.snapshot(BacklogDoc, api.conversationId, ctx))?.items ?? [];
          const refusal = dispatchRefusal(items, args.key, { wip: rules.wip.maxRunningTasks, stopped: isStopped(rules, "inner") });
          if (refusal !== undefined) return { output: text(refusal), isError: true };
          const item = items.find((i) => i.key === args.key)!;
          if (item.repo === undefined) return { output: text("The item has no repository; set it in write_spec."), isError: true };
          if (!rules.allowlist.repos.includes(item.repo)) return { output: text(`${item.repo} is not on the allowlist.`), isError: true };
          const rig = await rigFor(item.repo);
          const taskId = await api.commit(async (tx) => {
            // snapshot で確かめたあとに別の dispatch が先に入っていないよう、書く commit の中でもう一度確かめる。
            const current = (await tx.doc(BacklogDoc, api.conversationId)).items;
            const again = dispatchRefusal(current, args.key, { wip: rules.wip.maxRunningTasks, stopped: isStopped(rules, "inner") });
            if (again !== undefined) return again;
            const id = await tx.createTask(
              innerLoop,
              {
                key: item.key,
                kind: item.kind,
                title: item.title,
                repo: item.repo!,
                ...(item.incidents === undefined ? {} : { incidents: [...item.incidents] }),
                specKey: item.specKey!,
                rig,
                attempt: item.attempts + 1,
                pmConversation: api.conversationId,
                ...(item.issue === undefined ? {} : { issue: item.issue }),
                ...(item.thread === undefined ? {} : { thread: item.thread }),
              },
              // PM が次の入力に答えられるよう、Inner Loop の task は PM の会話の仕事に数えない。
              { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true },
            );
            const target = (await tx.doc(BacklogDoc, api.conversationId)).items.find((i) => i.key === args.key)!;
            target.status = "running";
            target.taskId = id;
            target.attempts += 1;
            return id;
          }, ctx);
          if (typeof taskId === "string") return { output: text(taskId), isError: true };
          return { output: text(`Dispatched ${args.key} as task ${taskId}.`) };
        },
      });

      const slackPost = defineTool({
        name: "slack_post",
        description: "Post to an allowlisted Slack channel: the weekly progress, a reply in a thread formica is part of, or a new thread to consult people.",
        parameters: obj({ channel: str(), text: str({ minLength: 1, maxLength: 4000 }), purpose: oneOf(["progress", "reply", "consultation"] as const), threadTs: opt(str()) }),
        execute: async (args, api, ctx) => {
          const record = (await api.snapshot(SlackDoc, ctx)) ?? { threads: [], lastProgressAt: 0 };
          const items = (await api.snapshot(BacklogDoc, api.conversationId, ctx))?.items ?? [];
          const facts = slackPostFacts(record, items, args, api.now());
          if (typeof facts === "string") return { output: text(facts), isError: true };
          const decision = deps.policy().authorizeOutput({ role: "pm", action: "slack_post", channel: args.channel, ...facts });
          if (!decision.allowed) return { output: text("The trust policy does not allow that post."), isError: true };
          if (deps.slack === undefined) return { output: text("Slack is not configured"), isError: true };
          const posted = await deps.slack.postMessage({ channel: args.channel, text: args.text, ...(args.threadTs === undefined ? {} : { thread_ts: args.threadTs }) });
          await api.commit(async (tx) => {
            const doc = await tx.doc(SlackDoc);
            // 新しく立てたスレッドは、formica が関わったスレッドとして覚え、あとの返信を許す。
            if (args.threadTs === undefined) doc.threads = [...doc.threads, `${args.channel}:${posted.ts}`].slice(-500);
            if (facts.weeklyProgress) doc.lastProgressAt = api.now();
          }, ctx);
          return { output: text("Posted.") };
        },
      });

      const openIssue = defineTool({
        name: "open_issue",
        description: "Open a GitHub issue in an allowlisted repository, as a colleague would, for work that needs humans or other teams.",
        parameters: obj({ repo: str(), title: str({ minLength: 1 }), body: str() }),
        execute: async (args, api) => {
          // Issue を立てるのは publisher で、PM の Pod は GitHub のトークンを持たない。
          await sendRemote(session.services, api.taskId, {
            role: "publisher",
            sessionId: deps.sessions.publisher,
            requestId: `issue:${api.callId}`,
            key: `issue-${api.callId}`,
            content: "Open an issue",
            data: { op: "issue", repo: args.repo, title: args.title, body: args.body },
          });
          return { output: text("Asked the publisher to open the issue.") };
        },
      });

      const recentSignals = defineTool({
        name: "recent_signals",
        description: "Count Sentry errors, alarms and reactions to formica's work in the last hours, grouped by source, type and incident. Returns counts only, never text.",
        parameters: obj({ hours: int({ minimum: 1, maximum: 24 * 14 }) }),
        execute: async (args) => {
          if (deps.events === undefined) return { output: text("No event store is connected."), isError: true };
          const since = new Date((deps.now ?? Date.now)() - args.hours * 60 * 60 * 1000).toISOString();
          return { output: text(summarizeSignals(await deps.events.since(since, 1000))) };
        },
      });

      const vision = textOf(await fixed?.get("vision.md")) ?? "";
      const constitution = textOf(await fixed?.get("constitution.md")) ?? "";
      const kpis = deps.rules().kpi.map((k) => `- ${k.name}: target ${k.target} ${k.unit}`).join("\n");
      const opened = await openRole(
        session,
        deps,
        {
          role: "pm",
          loop: "inner",
          defaultMode: "light",
          tasks: [innerLoop, Wake],
          extensions: [
            defineExtension({
              name: "formica.pm",
              tools: [backlogAdd, backlogUpdate, writeSpec, dispatch, slackPost, openIssue, recentSignals],
            }),
            defineExtension({
              name: "formica.pm-context",
              sections: [
                // 固定層の vision と constitution と KPI を読む。書き換える道具は持たない。
                section("vision", () => `# Vision\n${vision}\n\n# Constitution\n${constitution}\n\n# KPIs\n${kpis}`),
              ],
            }),
            createContextExtension({ contextWindow: deps.contextWindow ?? 200_000 }),
          ],
          maxTurns: 40,
        },
        context,
      );
      // 毎朝の計画と週に一度の進捗を起こす task を、一つずつ用意する。
      await opened.harness.commit(async (tx) => {
        const doc = await tx.doc(PmDoc);
        for (const kind of ["morning", "weekly"] as const) {
          if (doc[kind] !== 0) continue;
          doc[kind] = await tx.createTask(Wake, { kind }, { ownership: { kind: "conversation" }, conversationId: opened.root.id, background: true });
        }
      }, context);
      return asSession(opened, {
        // 閉じられた PR と revert、harness の改善の知らせは、モデルに任せず backlog に反映する。
        // 直す対象は製品ではなくファクトリーなので、閉じた PR の Issue は harness が良くなるまで待たせ、良くなったら最初から実装し直す。
        onEntry: async (tx, conversationId, entry) => {
          rememberCandidate((await tx.doc(CandidateDoc)).refs, entry);
          applyBacklogEntry((await tx.doc(BacklogDoc, conversationId as never)).items, entry);
        },
      });
    },
  };
}
