import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import { renderTodo, TODO_NUDGE, TODO_NUDGE_LIMIT, TodoExtension } from "../src/extensions/todo.ts";
import { fauxAssistantMessage, fauxToolCall, harnessWith } from "./helpers.ts";

const call = (op: string, extra: Record<string, unknown> = {}) => fauxAssistantMessage(fauxToolCall("todo", { op, ...extra } as never), { stopReason: "toolUse" });

describe("todo", () => {
  it("renders the state of each step", () => {
    expect(renderTodo([{ id: 1, text: "read", status: "done", reason: null }, { id: 2, text: "fix", status: "doing", reason: null }, { id: 3, text: "docs", status: "dropped", reason: "not needed" }])).toBe("[x] 1. read\n[>] 2. fix\n[-] 3. docs (not needed)");
  });

  it("sends a run that tries to finish with open steps back, until they are done or the limit is reached", async () => {
    const h = await harnessWith({ extensions: [TodoExtension] });
    try {
      h.faux.setResponses([call("init", { items: ["read", "fix"] }), call("done", { id: "1" }), fauxAssistantMessage("All done."), call("done", { id: "2" }), fauxAssistantMessage("Now all done.")]);
      await (await h.root.submit({ type: "input", content: "go" }, context)).wait(context);
      const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
      const all = JSON.stringify(items);
      expect(all.split(TODO_NUDGE).length - 1).toBe(1);
      expect(all).toContain("[ ] 2. fix");
      expect(h.faux.getPendingResponseCount()).toBe(0);
    } finally {
      await h.close();
    }
  });

  it("refuses to drop a step without a reason, and stops nudging after the limit", async () => {
    const h = await harnessWith({ extensions: [TodoExtension] });
    try {
      const { results } = await h.call([{ name: "todo", args: { op: "init", items: ["a"] } }, { name: "todo", args: { op: "drop", id: "1" } }], Array.from({ length: TODO_NUDGE_LIMIT }, () => fauxAssistantMessage("done")));
      expect(results[1]).toMatchObject({ isError: true });
      expect(results[1]!.text).toContain("Say why");
      expect(h.faux.getPendingResponseCount()).toBe(0);
    } finally {
      await h.close();
    }
  });
});
