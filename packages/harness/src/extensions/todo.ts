import type { Message } from "@earendil-works/pi-ai";
import { defineDoc, defineExtension, defineTool, GenerationTask, hook } from "@earendil-works/pi-durable";
import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

type Status = "open" | "doing" | "done" | "dropped";
type Item = { id: number; text: string; status: Status; reason: string | null };

/** 作業の session の todo。会話ごとに一つで、fork は今の中身を引き継ぐ。 */
export const TodoDoc = defineDoc<{ items: Item[] }>({
  kind: "formica.todo",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ items: [] }),
  checkpointWhen: () => true,
});

/** todo が残っているのに終わろうとした run を、一つの run で戻す回数の上限。 */
export const TODO_NUDGE_LIMIT = 3;
export const TODO_NUDGE = "[formica] Your todo list still has open items:";

const text = (value: string) => [{ type: "text" as const, text: value }];

export function renderTodo(items: readonly Item[]): string {
  if (items.length === 0) return "The todo list is empty.";
  const mark: Record<Status, string> = { open: "[ ]", doing: "[>]", done: "[x]", dropped: "[-]" };
  return items.map((i) => `${mark[i.status]} ${i.id}. ${i.text}${i.reason === null ? "" : ` (${i.reason})`}`).join("\n");
}

const open = (items: readonly Item[]) => items.filter((i) => i.status === "open" || i.status === "doing");

/**
 * todo の extension。三つ以上の手順がある仕事は、初めに調べるところから確かめるところまでを todo にし、終わった手順はすぐ印を
 * 付けさせる。残りがあるうちに終わろうとすると、残りを見せて run に戻す。Oh My Pi の todo の道具と、途中で残りを知らせる
 * mid-run-todo-nudge に倣う。
 */
export const TodoExtension = defineExtension({
  name: "formica.todo",
  tools: [
    defineTool({
      name: "todo",
      description:
        "Track multi-step work. For 3 or more steps, call init with every step from investigation to verification, together with your first real tool call. Mark a step done as soon as it is, together with your next action; never spend a turn on todo alone. Drop a step that no longer applies, with a reason. You cannot finish while steps are open.",
      parameters: obj({
        op: oneOf(["init", "add", "start", "done", "drop", "show"]),
        items: opt(arr(str({ minLength: 1, maxLength: 300 }), { maxItems: 40 })),
        id: opt(str()),
        reason: opt(str({ maxLength: 300 })),
      }),
      execute: async (args, api, context) => {
        let shown = "";
        let error: string | undefined;
        await api.commit(async (tx) => {
          const doc = await tx.doc(TodoDoc, api.conversationId);
          const find = () => doc.items.find((i) => String(i.id) === args.id);
          switch (args.op) {
            case "init":
            case "add": {
              if ((args.items ?? []).length === 0) {
                error = `${args.op} needs items.`;
                break;
              }
              if (args.op === "init") doc.items = [];
              const base = doc.items.reduce((m, i) => Math.max(m, i.id), 0);
              doc.items = [...doc.items, ...(args.items ?? []).map((t, k) => ({ id: base + k + 1, text: t, status: "open" as const, reason: null }))];
              break;
            }
            case "start":
            case "done":
            case "drop": {
              const item = find();
              if (item === undefined) {
                error = `No todo item ${args.id ?? "(none)"}.`;
                break;
              }
              if (args.op === "drop" && (args.reason ?? "").trim() === "") {
                error = "Say why the step no longer applies.";
                break;
              }
              item.status = args.op === "start" ? "doing" : args.op === "done" ? "done" : "dropped";
              if (args.reason !== undefined) item.reason = args.reason;
              break;
            }
            case "show":
              break;
          }
          shown = renderTodo(doc.items);
        }, context);
        return error === undefined ? { output: text(shown) } : { output: text(`${error}\n${shown}`), isError: true };
      },
    }),
  ],
  hooks: [
    hook(GenerationTask, {
      onYield: async (_answer, api, context) => {
        const items = (await api.snapshot(TodoDoc, api.conversationId, context))?.items ?? [];
        const left = open(items);
        if (left.length === 0) return undefined;
        // 戻した回数は、run の初めの入力にたどり着くまで、戻したときの文を数える。
        const { items: entries } = await api.entries({ order: "descending" }, 200, undefined, context);
        let nudged = 0;
        for (const entry of entries) {
          const message = (entry as { model?: Message[] }).model?.[0];
          if (message?.role !== "user") continue;
          const said = typeof message.content === "string" ? message.content : message.content.map((p) => ("text" in p ? p.text : "")).join("");
          if (!said.startsWith(TODO_NUDGE)) break;
          nudged++;
        }
        if (nudged >= TODO_NUDGE_LIMIT) return undefined;
        return { continue: `${TODO_NUDGE}\n${renderTodo(left)}\nFinish them, or drop the ones that no longer apply with a reason, before you answer.` };
      },
    }),
  ],
});
