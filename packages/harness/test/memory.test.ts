import type { MemoryStore } from "@formica/core";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { RequestDoc } from "../src/docs.ts";
import { createMemoryExtension } from "../src/extensions/memory.ts";
import { fauxAssistantMessage, harnessWith } from "./helpers.ts";

describe("memory extension", () => {
  it("retains a note in one run and recalls it in a later one", async () => {
    const notes: { repo: string; note: string; sourceSession: string }[] = [];
    const store: MemoryStore = {
      retain: (note) => {
        notes.push(note);
        return Promise.resolve();
      },
      recall: (repo) => Promise.resolve(notes.filter((n) => n.repo === repo).map((n) => ({ note: n.note, at: "t" }))),
    };
    const h = await harnessWith({ extensions: [createMemoryExtension({ store, sessionId: "builder-7" })] });
    try {
      // どのリポジトリの覚え書きかは、依頼に付いてきた task のリポジトリで決まり、モデルは選べない。
      await h.harness.commit(async (tx) => {
        (await tx.doc(RequestDoc, h.root.id)).data = { repo: "acme/shop" };
      }, BACKGROUND_CONTEXT);
      await h.call([{ name: "retain", args: { note: "run npm test with CI=1" } }]);
      // 秘密に見える文字列は覚え書きに残さない。
      const refused = await h.call([{ name: "retain", args: { note: "the deploy token is ghs_abcdefghijklmnopqrstuvwxyz0123" } }]);
      expect(refused.results[0]).toMatchObject({ isError: true });
      const recalled = await h.call([{ name: "recall", args: {} }]);
      expect(recalled.results[0]!.text).toContain("run npm test with CI=1");
      expect(notes[0]).toMatchObject({ repo: "acme/shop", sourceSession: "builder-7" });
    } finally {
      await h.close();
    }
  });

  it("shows what earlier runs learned about the repository from the start, as hints", async () => {
    const store: MemoryStore = { retain: () => Promise.resolve(), recall: (repo) => Promise.resolve(repo === "acme/shop" ? [{ note: "the tests need CI=1", at: "t" }] : []) };
    const h = await harnessWith({ extensions: [createMemoryExtension({ store, sessionId: "builder-8" })] });
    try {
      await h.harness.commit(async (tx) => {
        (await tx.doc(RequestDoc, h.root.id)).data = { repo: "acme/shop" };
      }, BACKGROUND_CONTEXT);
      let seen = "";
      h.faux.setResponses([
        (ctx) => {
          seen = JSON.stringify(ctx.messages);
          return fauxAssistantMessage("done");
        },
      ]);
      await (await h.root.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
      expect(seen).toContain("the tests need CI=1");
      expect(seen).toContain("hints, not facts");
    } finally {
      await h.close();
    }
  });

  it("keeps showing the lessons once, without wrapping them in another <repo-memory> on every call", async () => {
    const store: MemoryStore = { retain: () => Promise.resolve(), recall: () => Promise.resolve([{ note: "the tests need CI=1", at: "t" }]) };
    const h = await harnessWith({ extensions: [createMemoryExtension({ store, sessionId: "builder-9" })] });
    try {
      await h.harness.commit(async (tx) => {
        (await tx.doc(RequestDoc, h.root.id)).data = { repo: "acme/shop" };
      }, BACKGROUND_CONTEXT);
      const seen: string[] = [];
      const answer = (ctx: { messages: unknown }) => {
        seen.push(JSON.stringify(ctx.messages));
        return fauxAssistantMessage("done");
      };
      h.faux.setResponses([answer, answer, answer]);
      for (const content of ["one", "two", "three"]) await (await h.root.submit({ type: "input", content }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
      expect(seen).toHaveLength(3);
      for (const messages of seen) expect(messages.split("<repo-memory>").length - 1, messages.slice(0, 300)).toBe(1);
    } finally {
      await h.close();
    }
  });
});
