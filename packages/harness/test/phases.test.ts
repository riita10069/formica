import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTask, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { permanentFailure, withRetries } from "../src/phases.ts";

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

  it("counts the failures in the checkpoint, so a phase picked up fresh after its sleep still gives up", async () => {
    let calls = 0;
    const seen: unknown[] = [];
    const make = () =>
      withRetries(
        defineTask<null, { phase: "go" }, string>({
          name: "test.counted",
          version: 1,
          initial: () => ({ phase: "go" }),
          phases: {
            go: (task) => {
              calls++;
              seen.push(task.state.checkpoint);
              return Promise.reject(new Error("GitHub is down"));
            },
          },
          abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
        }),
        { attempts: 2, baseMs: 1, giveUp: (_task, runtime, error, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: `gave up: ${String(error)}` } }), ctx) },
      );
    // 一回ごとに作り直した phase で回し、手元の数が残らない Pod の入れ替わりを真似る。
    const fresh = make();
    const Fresh = { ...fresh, definition: { ...fresh.definition, phases: { go: (task: never, runtime: never, ctx: never) => make().definition.phases.go(task, runtime, ctx) } } } as typeof fresh;
    const registry = createRegistry();
    registry.install(defineExtension({ name: "test", tasks: [Fresh] }));
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
    try {
      const root = await harness.root(context);
      const id = await harness.commit((tx) => tx.createTask(Fresh, null, { ownership: { kind: "conversation" }, conversationId: root.id }), context);
      const settled = await harness.waitForTask(id, context);
      expect(settled.state).toMatchObject({ status: "terminal", outcome: { status: "completed" } });
      expect(calls).toBe(3);
      expect(seen[2]).toMatchObject({ phase: "go", phaseFailures: { go: 2 } });
    } finally {
      await harness.close(context);
    }
  });

  it("gives up at once on a push GitHub will keep refusing", () => {
    expect(permanentFailure(new Error("remote: error: GH013: Repository rule violations found for refs/heads/formica/issue-40."))).toBe(true);
    expect(permanentFailure(new Error("refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission"))).toBe(true);
    expect(permanentFailure(new Error("fetch failed"))).toBe(false);
  });
});
