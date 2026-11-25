import {
  configure,
  defineExtension,
  defineTool,
  SubmissionSettled,
  type ModelRef,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { obj, str } from "@earendil-works/pi-schema";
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
): Promise<{ answer?: string; sleep?: true; failed?: string }> {
  if (api.wake === undefined) {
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
          requestId: `child:${api.taskId}`,
          notify: { taskId: api.taskId, key: "answered" },
        }),
      context,
    );
    return { sleep: true };
  }
  const state = await api.readSignal(SubmissionSettled, "answered", context);
  const settled = state !== undefined && "value" in state ? state.value : undefined;
  if (settled?.status !== "done" || !("answer" in settled) || settled.answer === undefined) {
    return { failed: settled !== undefined && "reason" in settled ? String(settled.reason) : "no answer" };
  }
  const answerId = settled.answer;
  const entry = await api.commit((tx) => tx.entry(answerId), context);
  return { answer: answerText(entry) ?? "" };
}

export function createSubagentExtension(options: { readonly model?: ModelRef } = {}) {
  const subagent = defineTool({
    name: "subagent",
    description:
      "Delegate a self-contained investigation to a child conversation that starts with none of your context, and get its answer back, keeping this context free. Write a full brief: the goal, where to look, what you already ruled out, and the exact answer you need. Call it several times in one response for independent questions. Do not delegate a lookup you could do in two calls.",
    parameters: obj({ task: str({ minLength: 1 }) }),
    replay: "safe",
    execute: async (args, api, context) => {
      const result = await runChild(
        api,
        args.task,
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

