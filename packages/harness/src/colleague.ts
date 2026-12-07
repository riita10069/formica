import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTask, type Harness, type JsonObject, type SessionDocToken } from "@earendil-works/pi-durable";
import { isStopped, type FixedLayerRules, type Loop, type Role } from "@formica/core";
import { withRetries } from "./phases.ts";

/**
 * GitHub と Slack の上で同僚として協働する役割。どの役割も自分の会話を一つ持ち、知らせと見回りで自分の仕事を見つける。
 * 役割どうしを直接つなぐ経路は無い。
 */
export const COLLEAGUE_ROLES = ["triage", "pm", "planner", "qa", "builder", "judge"] as const satisfies readonly Role[];
export type ColleagueRole = (typeof COLLEAGUE_ROLES)[number];

/** 役割の会話の ID。どの役割も一つの常駐の会話で動く。 */
export const colleagueSession = (role: ColleagueRole): string => role;

/** 見回りの間隔。知らせが落ちても、この間隔で GitHub を見直して仕事を拾う。 */
export const PATROL_MS = 15 * 60_000;

const PatrolDoc = defineDoc<{ task: number }>({
  kind: "formica.patrol",
  version: 1,
  scope: "session",
  initial: () => ({ task: 0 }),
  checkpointWhen: () => false,
});

type PatrolState = { phase: "wait" } | { phase: "look"; at: number };

/**
 * 見回りの extension。決まった間隔で、自分の役割の仕事が GitHub に無いかを見直すよう、自分の会話に頼む。人間が通知を
 * 見落としても Issue の一覧を見直すのと同じで、知らせが落ちても仕事が止まらない。停止スイッチの間は頼まない。
 */
export function createPatrol(options: {
  readonly role: ColleagueRole;
  readonly loop: Loop;
  readonly rules: () => FixedLayerRules;
  readonly prompt: string;
  /** 見回りの頼みに、その時の記録から足す一言。足すことが無ければ undefined。 */
  readonly note?: (snapshot: <T extends JsonObject>(token: SessionDocToken<T>) => Promise<Readonly<T> | undefined>, context: Context) => Promise<string | undefined>;
  readonly everyMs?: number;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}) {
  const every = options.everyMs ?? PATROL_MS;
  const Patrol = withRetries(defineTask<null, PatrolState, null>({
    name: `formica.patrol-${options.role}`,
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (_task, runtime, ctx) => {
        const at = runtime.now() + every;
        await runtime.sleepUntil(at, { phase: "look", at }, ctx);
      },
      look: async (task, runtime, ctx) => {
        if (task.state.checkpoint.phase !== "look") return;
        const at = task.state.checkpoint.at;
        if (isStopped(options.rules(), options.loop)) return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
        const root = await runtime.conversation(runtime.conversationId, ctx);
        const note = await options.note?.((token) => runtime.snapshot(token, ctx), ctx);
        await runtime.commit(async (tx) => {
          await root?.submit(tx, { type: "input", content: note === undefined ? options.prompt : `${options.prompt}\n\n${note}`, requestId: `patrol:${at}` });
          return { status: "running", checkpoint: { phase: "wait" } };
        }, ctx);
      },
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  }), {
    // 見回りが投げても、その回だけを諦めて次を待つ。faulted で終わると、二度と見回らない。
    giveUp: (_task, runtime, _error, ctx) => runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx),
    ...(options.log === undefined ? {} : { log: options.log }),
  });
  return {
    extension: defineExtension({ name: `formica.patrol`, tasks: [Patrol] }),
    /** 会話を開いたあとに呼ぶ。見回りの task が無ければ一つだけ作る。 */
    async start(harness: Harness, rootId: Parameters<Harness["conversation"]>[0], context: Context): Promise<void> {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(PatrolDoc);
        if (doc.task !== 0) return;
        doc.task = await tx.createTask(Patrol, null, { ownership: { kind: "conversation" }, conversationId: rootId, background: true });
      }, context);
    },
  };
}
