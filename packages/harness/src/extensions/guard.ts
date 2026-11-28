import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import { isStopped, type FixedLayerRules, type Loop, type Role } from "@formica/core";
import type { TrustPolicy } from "@formica/policy";

export interface GuardOptions {
  readonly role: Role;
  readonly loop: Loop;
  /** 固定層が更新されたら次の呼び出しから新しいものを使えるよう、関数で受け取る。 */
  readonly policy: () => TrustPolicy;
  readonly rules: () => FixedLayerRules;
  readonly audit?: (entry: { tool: string; allowed: boolean; reasons: readonly string[]; errors: readonly string[] }) => void;
}

/**
 * guard の extension。Cedar の信頼ポリシーで、すべてのツール呼び出しを実行の前に確かめる。
 * MCP の道具や、ツールの中から呼んだツールも ToolTask の hook を通るので、ここを避けて呼ぶ道は無い。
 * 拒んだ理由はモデルにも返す。ポリシーの評価が誤りになったときも拒む。
 */
export function createGuardExtension(options: GuardOptions) {
  return defineExtension({
    name: "formica.guard",
    hooks: [
      hook(ToolTask, {
        beforeTool: (call) => {
          const decision = options
            .policy()
            .authorizeTool({ role: options.role, tool: call.name, loop: options.loop, stopped: isStopped(options.rules(), options.loop) });
          options.audit?.({ tool: call.name, ...decision });
          if (decision.allowed) return undefined;
          const why = [...decision.reasons, ...decision.errors].join(", ") || "no policy permits it";
          return { block: `The trust policy refuses ${call.name} for ${options.role}: ${why}` };
        },
      }),
    ],
  });
}
