import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTask, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { withRetries } from "../src/phases.ts";

describe("withRetries", () => {
  it("retries a throwing phase and then gives the task back instead of leaving it faulted", async () => {
    let calls = 0;
    const Flaky = withRetries(
      defineTask<null, { phase: "go" }, string>({
        name: "test.flaky",
        version: 1,
        initial: () => ({ phase: "go" }),
        phases: {
          go: () => {
            calls++;
            return Promise.reject(new Error("GitHub is down"));
          },
        },
        abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
      }),
      {
        attempts: 2,
        baseMs: 1,
        giveUp: (_task, runtime, error, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: `gave up: ${String(error)}` } }), ctx),
      },
    );
    const registry = createRegistry();
    registry.install(defineExtension({ name: "test", tasks: [Flaky] }));
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
    try {
      const root = await harness.root(context);
      const id = await harness.commit((tx) => tx.createTask(Flaky, null, { ownership: { kind: "conversation" }, conversationId: root.id }), context);
      const settled = await harness.waitForTask(id, context);
      expect(settled.state).toMatchObject({ status: "terminal", outcome: { status: "completed", result: "gave up: Error: GitHub is down" } });
      expect(calls).toBe(3);
    } finally {
      await harness.close(context);
    }
  });
});
