import type { Context } from "@earendil-works/chord/context";

/* eslint-disable @typescript-eslint/no-explicit-any -- phase の task と runtime の型は、包む task の定義からそのまま取る。 */
type AnyPhase = (task: any, runtime: any, context: Context) => Promise<void>;
type PhaseOf<D extends { definition: { phases: Record<string, AnyPhase> } }> = D["definition"]["phases"][keyof D["definition"]["phases"]];
type TaskOf<D extends { definition: { phases: Record<string, AnyPhase> } }> = Parameters<PhaseOf<D>>[0];
type RuntimeOf<D extends { definition: { phases: Record<string, AnyPhase> } }> = Parameters<PhaseOf<D>>[1];
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * phase が投げたときに task を faulted で終わらせない。Pi Durable は投げた phase の task を faulted で終え、abort も呼ばないので、
 * その task の返事を待つ側は二度と起きない。投げたら間を倍にしながら同じ checkpoint でやり直し、決めた回数を超えたら giveUp に
 * 渡して、待つ側に答えられなかったと返す道に進ませる。giveUp も投げたら、またやり直す。
 * 数えた回数は眠るときの checkpoint に入れておく。眠りから起きた task は、別の Pod や開き直した session が拾うことがあり、
 * 手元の数だけでは毎回 1 回目に戻って、決めた回数を超えずに同じ失敗を永く繰り返す。
 * 何度やっても通らない失敗 (GitHub の ruleset が断った push など) は、数えずにすぐ giveUp に渡す。
 */
export function withRetries<D extends { definition: { phases: Record<string, AnyPhase> } }>(
  defined: D,
  options: {
    readonly attempts?: number;
    readonly baseMs?: number;
    readonly giveUp: (task: TaskOf<D>, runtime: RuntimeOf<D>, error: unknown, context: Context) => Promise<void>;
    readonly log?: (message: string, fields: Record<string, unknown>) => void;
    /** やり直しても同じ結果になる失敗か。既定は permanentFailure。 */
    readonly permanent?: (error: unknown) => boolean;
  },
): D {
  const failures = new Map<string, number>();
  const phases: Record<string, AnyPhase> = {};
  for (const [name, phase] of Object.entries(defined.definition.phases)) {
    phases[name] = async (task: { id: number; state: { checkpoint: unknown } }, runtime: { now(): number; sleepUntil(at: number, checkpoint: unknown, context: Context): Promise<void> }, context: Context) => {
      const key = `${task.id}:${name}`;
      try {
        await phase(task, runtime, context);
        failures.delete(key);
      } catch (error) {
        const checkpoint = task.state.checkpoint;
        const counted = isRecord(checkpoint) && isRecord(checkpoint[FAILURES]) ? checkpoint[FAILURES][name] : undefined;
        const count = Math.max(failures.get(key) ?? 0, typeof counted === "number" ? counted : 0) + 1;
        failures.set(key, count);
        const permanent = (options.permanent ?? permanentFailure)(error);
        options.log?.("task phase failed", { taskId: task.id, phase: name, attempt: count, ...(permanent ? { permanent } : {}), error: String(error) });
        if (permanent || count > (options.attempts ?? 3)) {
          try {
            await options.giveUp(task, runtime, error, context);
            failures.delete(key);
            return;
          } catch (lost) {
            options.log?.("could not give a failed task back", { taskId: task.id, phase: name, error: String(lost) });
          }
        }
        const wait = Math.min((options.baseMs ?? 30_000) * 2 ** (count - 1), 30 * 60_000);
        const next = isRecord(checkpoint) ? { ...checkpoint, [FAILURES]: { ...(isRecord(checkpoint[FAILURES]) ? checkpoint[FAILURES] : {}), [name]: count } } : checkpoint;
        await runtime.sleepUntil(runtime.now() + wait, next, context);
      }
    };
  }
  return { ...defined, definition: { ...defined.definition, phases } };
}

/** checkpoint に足す、phase ごとの失敗の数の欄。phase が次の checkpoint を書けば消える。 */
const FAILURES = "phaseFailures";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * やり直しても通らない失敗。GitHub の ruleset (GH013) と、App に権限が無い workflow の書き換えは、人が設定を変えるまで同じ答えになる。
 */
export function permanentFailure(error: unknown): boolean {
  return /\bGH013\b|refusing to allow a GitHub App to create or update workflow/.test(String(error));
}
