import type { MemoryStore } from "@formica/core";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { RequestDoc } from "../src/docs.ts";
import { createMemoryExtension } from "../src/extensions/memory.ts";
import { harnessWith } from "./helpers.ts";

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
      const recalled = await h.call([{ name: "recall", args: {} }]);
      expect(recalled.results[0]!.text).toContain("run npm test with CI=1");
      expect(notes[0]).toMatchObject({ repo: "acme/shop", sourceSession: "builder-7" });
    } finally {
      await h.close();
    }
  });
});
