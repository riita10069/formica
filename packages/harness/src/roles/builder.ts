import type { Context } from "@earendil-works/chord/context";
import { CodingExtension } from "../extensions/coding.ts";
import { createContextExtension } from "../extensions/context.ts";
import { createLspExtension, type LspServerConfig } from "../extensions/lsp.ts";
import { createMemoryExtension } from "../extensions/memory.ts";
import { createRalphExtension } from "../extensions/ralph.ts";
import { createReviewExtension } from "../extensions/review.ts";
import { createSubagentExtension } from "../extensions/subagent.ts";
import { ProvisionExtension } from "../sandbox-env.ts";
import type { RoleRuntime } from "../worker.ts";
import { asSession, openRole, type RoleDeps } from "./common.ts";

/**
 * builder の役割。plan の一件を重い sandbox で実装し、ビルドとテストを回す。止めるかどうかは ralph の hook が決め、
 * 通れば commit と tag を打って作業ツリーを bundle にする。push はしない。GitHub のトークンは builder の Pod に無い。
 * Ralph の一件ごとの run は、依頼の handoff で新しい context から始まる。
 */
export function builderRole(deps: RoleDeps & { readonly lsp?: readonly LspServerConfig[] }): RoleRuntime {
  return {
    role: "builder",
    async open(session, context: Context) {
      if (deps.memory === undefined) throw new Error("builder needs a memory store");
      const smallModel = deps.smallModel === undefined ? {} : { model: deps.smallModel };
      const opened = await openRole(
        session,
        deps,
        {
          role: "builder",
          loop: "inner",
          defaultMode: "heavy",
          extensions: [
            CodingExtension,
            ProvisionExtension,
            createLspExtension({ servers: deps.lsp ?? [] }),
            createReviewExtension(smallModel),
            createSubagentExtension(smallModel),
            createMemoryExtension({ store: deps.memory, sessionId: session.sessionId }),
            createContextExtension({ contextWindow: deps.contextWindow ?? 200_000 }),
            createRalphExtension({
              objects: deps.objects,
              sessionId: session.sessionId,
              maxContinues: (await deps.configs.active("builder"))?.data.tools.maxContinues ?? 6,
            }),
          ],
          maxTurns: 120,
        },
        context,
      );
      return asSession(opened, {
        // task が止められたら、会話を止めてから sandbox を消す。
        abort: async (_reason, ctx) => {
          await opened.root.abort(ctx, { background: true });
          await deps.router.release(session.sessionId);
        },
      });
    },
  };
}
