import { defineExtension, defineTool, section, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { looksLikeSecret, type MemoryStore } from "@formica/core";
import { RequestDoc } from "../docs.ts";
import { shownBody } from "./shown.ts";

const text = (value: string) => [{ type: "text" as const, text: value }];

/**
 * memory の extension。リポジトリごとに学んだことを retain で残し、次の run で recall する。
 * Ralph の一件ごとの run は新しい context で始まるので、ビルドの癖や避けるべき落とし穴はここに残して引き継ぐ。
 * Oh My Pi の retain と recall の考え方を、task をまたいで残る Aurora の表の上に作り直した。
 */
export function createMemoryExtension(options: { readonly store: MemoryStore; readonly sessionId: string }) {
  // どのリポジトリの覚え書きかは、モデルに選ばせず、依頼に付いてきた task のリポジトリで決める。ほかのリポジトリの覚え書きを
  // 書き換えたり読んだりさせないため。
  const repoOf = async (api: ToolExecutionApi, ctx: Context): Promise<string | undefined> => {
    const repo = (await api.snapshot(RequestDoc, api.conversationId, ctx))?.data.repo;
    return typeof repo === "string" && repo !== "" ? repo : undefined;
  };
  const retain = defineTool({
    name: "retain",
    description: "Remember a durable fact about this task's repository (build quirks, conventions, pitfalls) for future runs.",
    parameters: obj({ note: str({ minLength: 1, maxLength: 2000 }) }),
    execute: async (args, api, ctx) => {
      const repo = await repoOf(api, ctx);
      if (repo === undefined) return { output: text("This conversation works on no repository."), isError: true };
      // 覚え書きはほかの run が読み、消えずに残るので、秘密に見える文字列は残さない。
      if (looksLikeSecret(args.note)) return { output: text("That note looks like it contains a secret or a token; write the lesson without it."), isError: true };
      await options.store.retain({ repo, note: args.note, sourceSession: options.sessionId });
      return { output: text("Remembered.") };
    },
  });
  const recall = defineTool({
    name: "recall",
    description: "Recall what earlier runs learned about this task's repository, newest first, optionally filtered by words.",
    parameters: obj({ query: opt(str()) }),
    replay: "safe",
    execute: async (args, api, ctx) => {
      const repo = await repoOf(api, ctx);
      if (repo === undefined) return { output: text("This conversation works on no repository."), isError: true };
      const notes = await options.store.recall(repo, args.query, 20);
      return { output: text(notes.map((n) => `- (${n.at}) ${n.note}`).join("\n") || "Nothing remembered yet.") };
    },
  });
  // 前の run が残した覚え書きを、初めから system prompt に見せる。recall を呼ぶのを待つと、同じ落とし穴に二度はまる。Oh My Pi の
  // memories の read-path に倣い、覚え書きは手がかりで事実ではないと書き添える。一度描いたら同じ文を返し、prompt cache を保つ。
  const lessons = section("repo-memory", async (input, ctx) => {
    const shown = shownBody(input.shown, "repo-memory");
    if (shown !== undefined) return shown;
    const repo = (await input.read.snapshot(RequestDoc, input.conversationId, ctx))?.data.repo;
    if (typeof repo !== "string" || repo === "") return undefined;
    const notes = await options.store.recall(repo, undefined, 20);
    if (notes.length === 0) return undefined;
    return [
      `Lessons earlier runs recorded about ${repo}. They are hints, not facts: check one against the current files before relying on it, and retain a corrected note when it is wrong.`,
      ...notes.map((n) => `- ${n.note}`),
    ].join("\n");
  });
  return defineExtension({ name: "formica.memory", tools: [retain, recall], sections: [lessons] });
}
