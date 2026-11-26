import {
  configure,
  defineExtension,
  defineTool,
  SubmissionSettled,
  type ModelRef,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { answerText } from "../remote.ts";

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

export function createSubagentExtension(options: { readonly model?: ModelRef } = {}) {
  const subagent = defineTool({
    name: "subagent",
    description:
      "Delegate a self-contained investigation to a child conversation that starts with none of your context, and get its answer back, keeping this context free. Write a full brief: the goal, where to look, what you already ruled out, and the exact answer you need. Give fields to get the answer back as one JSON object with those fields. Call it several times in one response for independent questions. Do not delegate a lookup you could do in two calls.",
    parameters: obj({ task: str({ minLength: 1 }), fields: opt(arr(str({ minLength: 1, maxLength: 60 }), { minItems: 1, maxItems: 20 })) }),
    replay: "safe",
    execute: async (args, api, context) => {
      const fields = args.fields;
      const child = {
        instructions:
          "You are a focused helper. Keep calling tools until you can answer; never end on a plan or a question. Answer concisely with the facts and file:line references the caller needs, and mark anything you did not verify.",
        withoutExtensions: ["formica.subagent", "formica.review", "formica.ralph", "formica.todo", "formica.config"],
        ...(options.model === undefined ? {} : { model: options.model }),
      };
      // 欄を決めたときは、答えが決めた形でなければ、一度だけ形を示して答え直させる。
      if (fields !== undefined && api.wake !== undefined && (await api.readSignal(SubmissionSettled, "answered", context)) !== undefined) {
        const first = await runChild(api, "", child, context);
        const parsed = first.answer === undefined ? undefined : structuredAnswer(first.answer, fields);
        if (parsed !== undefined && "value" in parsed) return { output: text(JSON.stringify(parsed.value, null, 2)) };
        if (first.failed !== undefined) return { output: text(`The subagent did not answer: ${first.failed}`), isError: true };
        const retry = await runChild(api, `Your answer could not be used: ${parsed?.problem ?? "no answer"}. ${formatOf(fields)}`, child, context, "answered-again");
        if (retry.sleep === true) return { sleep: { signals: [SubmissionSettled.key("answered-again")] } };
        if (retry.failed !== undefined) return { output: text(`The subagent did not answer: ${retry.failed}`), isError: true };
        const again = structuredAnswer(retry.answer ?? "", fields);
        if ("value" in again) return { output: text(JSON.stringify(again.value, null, 2)) };
        return { output: text(`The subagent's answer did not have the asked form: ${again.problem}.\n${retry.answer ?? ""}`), isError: true };
      }
      const result = await runChild(
        api,
        fields === undefined ? args.task : `${args.task}\n\n${formatOf(fields)}`,
        {
          instructions:
            "You are a focused helper. Keep calling tools until you can answer; never end on a plan or a question. Answer concisely with the facts and file:line references the caller needs, and mark anything you did not verify.",
          withoutExtensions: ["formica.subagent", "formica.review", "formica.ralph", "formica.todo", "formica.config"],
          ...(options.model === undefined ? {} : { model: options.model }),
        },
        context,
      );
      if (result.sleep === true) return { sleep: { signals: [SubmissionSettled.key("answered")] } };
      if (result.failed !== undefined) return { output: text(`The subagent did not answer: ${result.failed}`), isError: true };
      return { output: text(result.answer ?? "") };
    },
  });
  return defineExtension({ name: "formica.subagent", tools: [subagent] });
}

