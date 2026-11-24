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
 */
export function withRetries<D extends { definition: { phases: Record<string, AnyPhase> } }>(
  defined: D,
  options: {
    readonly attempts?: number;
    readonly baseMs?: number;
    readonly giveUp: (task: TaskOf<D>, runtime: RuntimeOf<D>, error: unknown, context: Context) => Promise<void>;
    readonly log?: (message: string, fields: Record<string, unknown>) => void;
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
        const count = (failures.get(key) ?? 0) + 1;
        failures.set(key, count);
        options.log?.("task phase failed", { taskId: task.id, phase: name, attempt: count, error: String(error) });
        if (count > (options.attempts ?? 3)) {
          try {
            await options.giveUp(task, runtime, error, context);
            failures.delete(key);
            return;
          } catch (lost) {
            options.log?.("could not give a failed task back", { taskId: task.id, phase: name, error: String(lost) });
          }
        }
        const wait = Math.min((options.baseMs ?? 30_000) * 2 ** (count - 1), 30 * 60_000);
        await runtime.sleepUntil(runtime.now() + wait, task.state.checkpoint, context);
      }
    };
  }
  return { ...defined, definition: { ...defined.definition, phases } };
}
