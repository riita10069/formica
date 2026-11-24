import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { MemoryStore } from "@formica/core";

const text = (value: string) => [{ type: "text" as const, text: value }];

/**
 * memory の extension。リポジトリごとに学んだことを retain で残し、次の run で recall する。
 * Ralph の一件ごとの run は新しい context で始まるので、ビルドの癖や避けるべき落とし穴はここに残して引き継ぐ。
 * Oh My Pi の retain と recall の考え方を、task をまたいで残る Aurora の表の上に作り直した。
 */
export function createMemoryExtension(options: { readonly store: MemoryStore; readonly sessionId: string }) {
  const retain = defineTool({
    name: "retain",
    description: "Remember a durable fact about a repository (build quirks, conventions, pitfalls) for future runs.",
    parameters: obj({ repo: str(), note: str({ minLength: 1, maxLength: 2000 }) }),
    execute: async (args) => {
      await options.store.retain({ repo: args.repo, note: args.note, sourceSession: options.sessionId });
      return { output: text("Remembered.") };
    },
  });
  const recall = defineTool({
    name: "recall",
    description: "Recall what earlier runs learned about a repository, newest first, optionally filtered by words.",
    parameters: obj({ repo: str(), query: opt(str()) }),
    replay: "safe",
    execute: async (args) => {
      const notes = await options.store.recall(args.repo, args.query, 20);
      return { output: text(notes.map((n) => `- (${n.at}) ${n.note}`).join("\n") || "Nothing remembered yet.") };
    },
  });
  return defineExtension({ name: "formica.memory", tools: [retain, recall] });
}
