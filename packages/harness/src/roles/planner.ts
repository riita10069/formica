import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import { ResultDoc } from "../docs.ts";
import { findTool, grepTool, readTool } from "../extensions/coding.ts";
import { createContextExtension } from "../extensions/context.ts";
import type { RoleRuntime } from "../worker.ts";
import { asSession, openRole, type RoleDeps } from "./common.ts";

export interface PlanItem {
  readonly title: string;
  readonly detail: string;
}

/**
 * planner の役割。spec を実装の手順に分ける。軽い sandbox で仕様とコードを読むだけで、書く道具は持たない。
 * plan はオブジェクトストアに置き、返事にはキーだけを載せる。
 */
export function plannerRole(deps: RoleDeps): RoleRuntime {
  return {
    role: "planner",
    async open(session, context: Context) {
      const writePlan = defineTool({
        name: "write_plan",
        description: "Record the ordered plan. Each item must be finishable in one builder run and keep the build green.",
        parameters: obj({ items: arr(obj({ title: str({ minLength: 1 }), detail: str() }), { minItems: 1, maxItems: 30 }) }),
        execute: async (args, api, ctx) => {
          const key = `plans/${session.sessionId}.json`;
          await deps.objects.put(key, JSON.stringify(args.items satisfies PlanItem[]));
          await api.commit(async (tx) => {
            (await tx.doc(ResultDoc, api.conversationId)).value = { planKey: key, count: args.items.length };
          }, ctx);
          return { output: [{ type: "text", text: `Recorded ${args.items.length} items.` }] };
        },
      });
      const opened = await openRole(
        session,
        deps,
        {
          role: "planner",
          loop: "inner",
          defaultMode: "light",
          extensions: [
            defineExtension({ name: "formica.planner", tools: [readTool, grepTool, findTool, writePlan] }),
            createContextExtension({ contextWindow: deps.contextWindow ?? 200_000 }),
          ],
          maxTurns: 60,
        },
        context,
      );
      return asSession(opened);
    },
  };
}
