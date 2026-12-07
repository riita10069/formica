import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type { MailboxMessage, SessionDirectory, SessionInfo } from "@formica/core";
import { describe, expect, it } from "vitest";
import { createDeskTask } from "../src/desk.ts";

describe("a desk task whose desk is closed", () => {
  it("ends instead of sleeping until the deadline on a request nobody reads", async () => {
    // worker は机を一分ごとに確かめて閉じるので、閉じた直後に作業が次の件を頼むことがある。
    const sessions = new Map<string, SessionInfo>();
    const sent: { sessionId: string; message: MailboxMessage }[] = [];
    const directory = {
      create: (info: { sessionId: string; role: SessionInfo["role"] }) => {
        if (!sessions.has(info.sessionId)) sessions.set(info.sessionId, { sessionId: info.sessionId, role: info.role, status: "closed" } as unknown as SessionInfo);
        return Promise.resolve();
      },
      get: (sessionId: string) => Promise.resolve(sessions.get(sessionId)),
      ownedBy: () => Promise.resolve([...sessions.values()]),
      send: (_id: string, sessionId: string, message: MailboxMessage) => Promise.resolve(void sent.push({ sessionId, message })),
    } as unknown as SessionDirectory;
    const Desk = createDeskTask<null>({
      name: "test.desk",
      role: "builder",
      services: () => ({ sessionId: "builder", directory }),
      initialMemo: () => null,
      next: () => Promise.resolve({ ask: { sessionId: "builder-acme-shop-1-9", content: "item 2" }, memo: null }),
      timeoutMs: 60 * 60_000,
    });
    const registry = createRegistry();
    registry.install(defineExtension({ name: "test", tasks: [Desk] }));
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
    try {
      const root = await harness.root(context);
      const id = await harness.commit((tx) => tx.createTask(Desk, null, { ownership: { kind: "conversation" }, conversationId: root.id }), context);
      const settled = await harness.waitForTask(id, context);
      expect(settled.state).toMatchObject({ status: "terminal", outcome: { status: "completed" } });
      expect(sent.some((s) => s.message.kind === "submit")).toBe(true);
    } finally {
      await harness.close(context);
    }
  });
});
