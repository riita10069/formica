import {
  configure,
  defineExtension,
  defineTool,
  section,
  SubmissionSettled,
  ToolResultEntry,
  type ModelRef,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { ChildKeyDoc, SubagentDoc } from "../docs.ts";
import { answerText } from "../remote.ts";
import { describeCharter, rigFromRequest } from "./browser.ts";

const text = (value: string) => [{ type: "text" as const, text: value }];

export interface ChildOptions {
  /** 子の会話のモデル。調べものと要約には安いモデルを使い、親の予算を使いすぎない。 */
  readonly model?: ModelRef;
  readonly instructions: string;
  /** 子の会話から外す extension の名前。子が子を作り続けないよう、subagent と review は外す。 */
  readonly withoutExtensions: readonly string[];
}

/**
 * 子の会話に仕事を任せて答えを待つ。子はこのツール呼び出しの task が持つ会話で、待つ間は SubmissionSettled で
 * 眠るので、親も子も Pod を持たない。呼び出しを止めれば子も止まる。Pi Durable の subagent の作り方に沿う。
 */
export async function runChild(
  api: ToolExecutionApi,
  prompt: string,
  options: ChildOptions,
  context: Context,
  key = "answered",
): Promise<{ answer?: string; sleep?: true; failed?: string }> {
  if (api.wake === undefined || (key !== "answered" && (await api.readSignal(SubmissionSettled, key, context)) === undefined)) {
    const child = await api.commit(async (tx) => {
      const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
      if (existing !== undefined) return existing.id;
      const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
      // 子の会話に親を記す。子は親の rig を読み、自分のブラウザで歩く。
      (await tx.doc(SubagentDoc, created.id)).parent = Number(api.conversationId);
      const agent = await api.agent(context);
      await configure(tx, created.id, {
        extensions: agent.extensions.filter((e) => !options.withoutExtensions.includes(e.name)),
        instructions: options.instructions,
        ...(options.model === undefined ? {} : { model: options.model }),
      });
      return created.id;
    }, context);
    const handle = await api.conversation(child, context);
    if (handle === undefined) return { failed: "the child conversation is gone" };
    await api.commit(
      (tx) =>
        handle.submit(tx, {
          type: "input",
          content: prompt,
          requestId: key === "answered" ? `child:${api.taskId}` : `child:${api.taskId}:${key}`,
          notify: { taskId: api.taskId, key },
        }),
      context,
    );
    return { sleep: true };
  }
  const state = await api.readSignal(SubmissionSettled, key, context);
  const settled = state !== undefined && "value" in state ? state.value : undefined;
  if (settled?.status !== "done" || !("answer" in settled) || settled.answer === undefined) {
    return { failed: settled !== undefined && "reason" in settled ? String(settled.reason) : "no answer" };
  }
  const answerId = settled.answer;
  const entry = await api.commit((tx) => tx.entry(answerId), context);
  return { answer: answerText(entry) ?? "" };
}

export interface ChildBrief {
  /** 子を見分ける名前。同じ呼び出しの中で重ならない。 */
  readonly key: string;
  readonly prompt: string;
  /** この子だけのモデル。無ければ options のモデル。 */
  readonly model?: ModelRef;
}

export type ChildrenResult =
  | { readonly sleep: readonly string[] }
  | { readonly answers: readonly { readonly key: string; readonly answer?: string; readonly failed?: string }[] };

/**
 * 一つのツール呼び出しから、子の会話を並べて走らせ、みな答えるまで待つ。最初の実行で子をすべて作って頼み、どれかが答えるたびに起き、
 * 答えていない子の signal でまた眠る。子は ChildKeyDoc の名前で見分けるので、起きたときに頼んだ中身を覚えておかなくてよい。
 * モデルに subagent を並べて呼ばせるのを待たず、harness が分けられると知っている仕事を harness の側で並べる。
 */
export async function runChildren(api: ToolExecutionApi, briefs: readonly ChildBrief[], options: ChildOptions, context: Context): Promise<ChildrenResult> {
  const keys = briefs.map((b) => b.key);
  if (new Set(keys).size !== keys.length) throw new Error(`child keys repeat: ${keys.join(", ")}`);
  if (api.wake === undefined) {
    const children = await api.commit(async (tx) => {
      const known = new Map<string, number>();
      for (const c of (await tx.scanConversations({ ownerTaskId: api.taskId }, 50)).items) known.set((await tx.doc(ChildKeyDoc, c.id)).key, c.id);
      const agent = await api.agent(context);
      const ids: number[] = [];
      for (const brief of briefs) {
        const existing = known.get(brief.key);
        if (existing !== undefined) {
          ids.push(existing);
          continue;
        }
        const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
        (await tx.doc(SubagentDoc, created.id)).parent = Number(api.conversationId);
        (await tx.doc(ChildKeyDoc, created.id)).key = brief.key;
        const model = brief.model ?? options.model;
        await configure(tx, created.id, {
          extensions: agent.extensions.filter((e) => !options.withoutExtensions.includes(e.name)),
          instructions: options.instructions,
          ...(model === undefined ? {} : { model }),
        });
        ids.push(created.id);
      }
      return ids;
    }, context);
    for (const [i, brief] of briefs.entries()) {
      const handle = await api.conversation(children[i]! as never, context);
      if (handle === undefined) return { answers: [{ key: brief.key, failed: "the child conversation is gone" }] };
      await api.commit(
        (tx) => handle.submit(tx, { type: "input", content: brief.prompt, requestId: `child:${api.taskId}:${brief.key}`, notify: { taskId: api.taskId, key: brief.key } }),
        context,
      );
    }
    return { sleep: keys };
  }
  const states = await Promise.all(keys.map(async (key) => ({ key, state: await api.readSignal(SubmissionSettled, key, context) })));
  const pending = states.filter((s) => s.state === undefined).map((s) => s.key);
  if (pending.length > 0) return { sleep: pending };
  const answers = [];
  for (const { key, state } of states) {
    const settled = state !== undefined && "value" in state ? state.value : undefined;
    if (settled?.status !== "done" || !("answer" in settled) || settled.answer === undefined) {
      answers.push({ key, failed: settled !== undefined && "reason" in settled ? String(settled.reason) : "no answer" });
      continue;
    }
    const answerId = settled.answer;
    const entry = await api.commit((tx) => tx.entry(answerId), context);
    answers.push({ key, answer: answerText(entry) ?? "" });
  }
  return { answers };
}

/**
 * 子の答えから、決めた欄を持つ一つの JSON の object を読む。Oh My Pi の structured subagent に倣い、親が子の答えを文として読み
 * 直さずに使えるようにする。``` で囲まれていても読む。欄が足りなければ、何が足りないかを返す。
 */
export function structuredAnswer(answer: string, fields: readonly string[]): { value: Record<string, unknown> } | { problem: string } {
  const body = answer.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return { problem: "the answer is not a JSON object" };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { problem: "the answer is not a JSON object" };
  const missing = fields.filter((field) => !(field in value));
  if (missing.length > 0) return { problem: `the answer has no ${missing.join(", ")}` };
  return { value: value as Record<string, unknown> };
}

const formatOf = (fields: readonly string[]) => `Answer with only one JSON object with exactly these fields: ${fields.join(", ")}. No prose around it.`;

/** 子の会話が record_exploration で残した charter の記録。道具が確かめて残した結果だけを読み、子の答えの文は読まない。 */
export interface ChildExploration {
  readonly charter: string;
  readonly verdict: string;
  readonly observed: string;
  readonly screenshots: readonly string[];
  readonly tree?: string;
}

/** このツール呼び出しの子の会話が、record_exploration の道具で通した記録。新しいものから並べる。 */
export async function childExplorations(api: Pick<ToolExecutionApi, "commit" | "taskId">, context: Context): Promise<ChildExploration[]> {
  return api.commit(async (tx) => {
    const found: ChildExploration[] = [];
    // 一つの呼び出しが並べた子がいれば、その子すべての記録を読む。
    for (const child of (await tx.scanConversations({ ownerTaskId: api.taskId }, 50)).items) {
    let cursor: Parameters<typeof tx.scanEntries>[2];
    for (let page = 0; page < 10; page++) {
      const { items, next } = (await tx.scanEntries({ conversationId: child.id, order: "descending" }, 500, cursor)) as { items: unknown[]; next?: typeof cursor };
      for (const entry of items) {
        if (!ToolResultEntry.is(entry as never)) continue;
        const result = (entry as { model?: { toolName?: string; isError?: boolean; details?: Partial<ChildExploration> }[] }).model?.[0];
        if (result?.toolName !== "record_exploration" || result.isError === true) continue;
        const d = result.details;
        if (typeof d?.charter !== "string" || typeof d.verdict !== "string") continue;
        found.push({ charter: d.charter, verdict: d.verdict, observed: typeof d.observed === "string" ? d.observed : "", screenshots: Array.isArray(d.screenshots) ? d.screenshots.filter((x): x is string => typeof x === "string") : [], ...(typeof d.tree === "string" ? { tree: d.tree } : {}) });
      }
      if (next === undefined) break;
      cursor = next;
    }
    }
    return found;
  }, context);
}

/** 子の会話への決まり。Claude Code の subagent に倣い、任された範囲だけを触り、何を変えて何を確かめたかを返させる。 */
export const CHILD_INSTRUCTIONS =
  "You are a focused helper working for another agent in the same sandbox and working tree. Keep calling tools until you can answer; never end on a plan or a question. " +
  "Edit only the files your brief names; other helpers may be working on other files at the same time. If the brief asks you to walk an exploration charter, open the product with the browser tool (you have your own browser), take the screenshots, and record it with record_exploration. " +
  "End with a short answer: the facts and file:line references the caller needs, the files you changed, and what you verified; mark anything you did not verify.";

/**
 * subagent を持つ会話への決まり。Claude Code が Task の道具を並べて使うのに倣い、並べられる仕事を一つずつ順に流さない。
 * 子の会話には subagent が無いので、この節も入らない。
 */
export const WORK_IN_PARALLEL = [
  "Work in parallel, the way a lead engineer hands work to teammates. Parallel work costs you no extra waiting. Delegate by default in these cases:",
  "- Checking: when exploration charters are left, call walk_charters once with their names. It starts one helper per charter at the same time, each with its own browser and the charter's full text, and they record the charters themselves. Do not walk them one by one.",
  "- Understanding: before you read or search more than about five files, or more than one area (for example server and UI), call subagent once with tasks, one task per area, each asking for the exact facts you need (file:line, function names, how the pieces connect). Do not read those files yourself first.",
  '- Building: when the item has parts in different files (for example an API handler, its store, and the UI page that calls it), write the core part yourself and give each other part to its own task with model "main" in one subagent call, with the interface it must use and the files it owns.',
  "- Reviewing: review already splits a wide change across reviewers; call it, do not review by hand.",
  "Keep for yourself only what needs the whole picture: the design, edits to shared files, and the final verify. Check what each helper changed before you finish.",
].join("\n");

const CHILD_EXTENSIONS_OFF = ["formica.subagent", "formica.review", "formica.ralph", "formica.todo", "formica.config"];

/** 一度の subagent の呼び出しで並べられる子の数。多すぎると sandbox と Bedrock の枠を食う。 */
export const MAX_PARALLEL_TASKS = 6;

const TASK_KEY = /^task-(\d+)$/;
const CHARTER_KEY = /^charter-(.+)$/;

/** 起きたときに、最初の実行が作った子の名前を数え直す。 */
async function childKeys(api: ToolExecutionApi, pattern: RegExp, context: Context): Promise<string[]> {
  return api.commit(async (tx) => {
    const found: string[] = [];
    for (const c of (await tx.scanConversations({ ownerTaskId: api.taskId }, 50)).items) {
      const key = (await tx.doc(ChildKeyDoc, c.id)).key;
      if (pattern.test(key)) found.push(key);
    }
    return found.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }, context);
}

export function createSubagentExtension(options: { readonly model?: ModelRef } = {}) {
  const child = (model: ModelRef | undefined) => ({ instructions: CHILD_INSTRUCTIONS, withoutExtensions: CHILD_EXTENSIONS_OFF, ...(model === undefined ? {} : { model }) });
  // 子が record_exploration で残した charter は、親の結果に載せる。ralph はこの結果からも、歩いた charter を数える。
  const finishWith = async (api: ToolExecutionApi, output: string, context: Context, isError = false) => {
    const explorations = await childExplorations(api, context);
    return { output: text(output), ...(isError ? { isError: true } : {}), ...(explorations.length === 0 ? {} : { details: { explorations: explorations as unknown as JsonValue } }) };
  };
  const modelOf = async (api: ToolExecutionApi, choice: "small" | "main" | undefined, context: Context) => (choice === "main" ? (await api.agent(context)).model : options.model);
  // 並べた子の答えを、頼んだ順に一つの結果にする。
  const joined = (answers: Extract<ChildrenResult, { answers: unknown }>, label: (key: string) => string) =>
    answers.answers.map((a) => `## ${label(a.key)}\n${a.failed !== undefined ? `The helper did not answer: ${a.failed}` : (a.answer ?? "").trim()}`).join("\n\n");

  const subagent = defineTool({
    name: "subagent",
    description: [
      "Start helper agents in fresh conversations that share your sandbox and working tree but none of your context, and get their answers back.",
      `Give task for one helper, or tasks (up to ${MAX_PARALLEL_TASKS}) to run several helpers at the same time in this one call; prefer tasks whenever the work splits.`,
      "Good uses: search or read across many files and report what matters, one task per area; write tests or code for separate modules whose files do not overlap; investigate separate questions. To walk exploration charters, use walk_charters instead.",
      "Write each brief as for a colleague who has seen nothing: the goal, the files and paths, what you already know or ruled out, the files it may edit, and exactly what answer you need. With a single task, give fields to get the answer back as one JSON object.",
      'model: "small" (default) for searching and reading; "main" for judging a design or writing code.',
      "Do not use it for a lookup you can do in two calls, or for edits that overlap another helper's files. You stay responsible for the result: check what it changed before you finish.",
    ].join(" "),
    parameters: obj({
      task: opt(str({ minLength: 1 })),
      tasks: opt(arr(obj({ task: str({ minLength: 1 }), model: opt(oneOf(["small", "main"] as const)) }), { minItems: 1, maxItems: MAX_PARALLEL_TASKS })),
      fields: opt(arr(str({ minLength: 1, maxLength: 60 }), { minItems: 1, maxItems: 20 })),
      model: opt(oneOf(["small", "main"] as const)),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      // 並べた子。最初の実行で頼み、起きるたびに残りを待つ。
      const parallel = args.tasks !== undefined || (api.wake !== undefined && (await childKeys(api, TASK_KEY, context)).length > 0);
      if (parallel) {
        const tasks = args.tasks ?? [];
        const briefs =
          api.wake === undefined
            ? await Promise.all(
                tasks.map(async (t, i) => {
                  const model = await modelOf(api, t.model ?? args.model, context);
                  return { key: `task-${i + 1}`, prompt: args.fields === undefined ? t.task : `${t.task}\n\n${formatOf(args.fields)}`, ...(model === undefined ? {} : { model }) };
                }),
              )
            : (await childKeys(api, TASK_KEY, context)).map((key) => ({ key, prompt: "" }));
        const result = await runChildren(api, briefs, child(options.model), context);
        if ("sleep" in result) return { sleep: { signals: result.sleep.map((key) => SubmissionSettled.key(key)) } };
        return finishWith(api, joined(result, (key) => `Task ${TASK_KEY.exec(key)?.[1] ?? key}`), context, result.answers.every((a) => a.failed !== undefined));
      }
      if (args.task === undefined) return { output: text("Give task, or tasks to run several helpers at the same time."), isError: true };
      const fields = args.fields;
      // main は親の会話のモデル。コードを書くのと設計を判じるのは、軽いモデルでは足りない。
      const one = child(await modelOf(api, args.model, context));
      const finish = (output: string) => finishWith(api, output, context);
      // 欄を決めたときは、答えが決めた形でなければ、一度だけ形を示して答え直させる。
      if (fields !== undefined && api.wake !== undefined && (await api.readSignal(SubmissionSettled, "answered", context)) !== undefined) {
        const first = await runChild(api, "", one, context);
        const parsed = first.answer === undefined ? undefined : structuredAnswer(first.answer, fields);
        if (parsed !== undefined && "value" in parsed) return finish(JSON.stringify(parsed.value, null, 2));
        if (first.failed !== undefined) return { output: text(`The subagent did not answer: ${first.failed}`), isError: true };
        const retry = await runChild(api, `Your answer could not be used: ${parsed?.problem ?? "no answer"}. ${formatOf(fields)}`, one, context, "answered-again");
        if (retry.sleep === true) return { sleep: { signals: [SubmissionSettled.key("answered-again")] } };
        if (retry.failed !== undefined) return { output: text(`The subagent did not answer: ${retry.failed}`), isError: true };
        const again = structuredAnswer(retry.answer ?? "", fields);
        if ("value" in again) return finish(JSON.stringify(again.value, null, 2));
        return { output: text(`The subagent's answer did not have the asked form: ${again.problem}.\n${retry.answer ?? ""}`), isError: true };
      }
      const result = await runChild(api, fields === undefined ? args.task : `${args.task}\n\n${formatOf(fields)}`, one, context);
      if (result.sleep === true) return { sleep: { signals: [SubmissionSettled.key("answered")] } };
      if (result.failed !== undefined) return { output: text(`The subagent did not answer: ${result.failed}`), isError: true };
      return finish(result.answer ?? "");
    },
  });

  /**
   * 残った charter を、charter ごとの子で同時に歩かせる。slidev-spot の #26 の builder は、charter を自分で一つずつ歩き、
   * ブラウザの道具を 224 回順に呼んだ。charter の本文は rig から harness が渡すので、親は製品への入り方だけを書けばよい。
   */
  const walkCharters = defineTool({
    name: "walk_charters",
    description:
      "Walk exploration charters at the same time: one helper per charter, each on the main model with its own browser and the charter's full text from the rig, recording the charter with record_exploration itself. Give the names of the charters left, and in context what every helper needs to know that the rig does not say (how to sign in, which data to use). Each helper reports what it saw and any problem; fix the problems yourself, then walk the failed charters again.",
    parameters: obj({
      charters: arr(str({ minLength: 1, maxLength: 80 }), { minItems: 1, maxItems: MAX_PARALLEL_TASKS }),
      context: opt(str({ maxLength: 4000 })),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const main = (await api.agent(context)).model;
      if (api.wake === undefined) {
        const rig = await rigFromRequest(api, context);
        const known = new Map((rig?.explore ?? []).map((c) => [c.name, c]));
        const unknown = args.charters.filter((name) => !known.has(name));
        if (rig === undefined || unknown.length > 0) return { output: text(`The rig has no charter named ${unknown.join(", ") || args.charters.join(", ")}.`), isError: true };
        const names = [...new Set(args.charters)];
        const briefs = names.map((name) => ({
          key: `charter-${name}`,
          prompt: [
            `Walk this exploration charter of the product in your own browser and record it with record_exploration (charter name "${name}"). Do not edit files and do not relaunch the product: it is already running in the shared sandbox, and the browser tool's "/" opens it.`,
            names.length > 1 ? `Other helpers walk ${names.filter((n) => n !== name).join(", ")} on the same product at the same time; name any data you create so it does not collide with theirs.` : "",
            args.context === undefined ? "" : `What the caller says you need to know:\n${args.context}`,
            describeCharter(known.get(name)!, rig),
            "Answer with the verdict you recorded, what you observed, and every problem you saw with the screen or step where you saw it.",
          ]
            .filter((l) => l !== "")
            .join("\n\n"),
          model: main,
        }));
        const result = await runChildren(api, briefs, child(main), context);
        if ("sleep" in result) return { sleep: { signals: result.sleep.map((key) => SubmissionSettled.key(key)) } };
        return finishWith(api, joined(result, (key) => `Charter ${CHARTER_KEY.exec(key)?.[1] ?? key}`), context);
      }
      const keys = await childKeys(api, CHARTER_KEY, context);
      const result = await runChildren(api, keys.map((key) => ({ key, prompt: "" })), child(main), context);
      if ("sleep" in result) return { sleep: { signals: result.sleep.map((key) => SubmissionSettled.key(key)) } };
      return finishWith(api, joined(result, (key) => `Charter ${CHARTER_KEY.exec(key)?.[1] ?? key}`), context);
    },
  });

  return defineExtension({ name: "formica.subagent", tools: [subagent, walkCharters], sections: [section("work-in-parallel", () => WORK_IN_PARALLEL)] });
}
