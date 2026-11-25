import type { Client } from "@temporalio/client";
import { controlQueueOf, dispatchOf, SIGNALS, workflowIdOf } from "./names.ts";
import type { SessionWorkflowInput } from "./workflows.ts";

export interface DispatcherOptions {
  /** 役割ごとの namespace の client。dispatcher だけが、すべての役割の namespace に signal を送れる。 */
  readonly client: (role: string) => Client;
  readonly roles: readonly string[];
  /** 仕事があり、どの worker も持っていない session。Aurora の mailbox と眠りの期限から決まる。 */
  readonly claimable: (role: string) => Promise<readonly string[]>;
  /** 同じ session に続けて知らせない間隔。知らせた workflow が activity を出し、worker が lease を取るまでの間。 */
  readonly quietMs?: number;
  readonly now?: () => number;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
  readonly timeouts?: SessionWorkflowInput["timeouts"];
}

/**
 * Aurora の mailbox と眠りの期限を、session の workflow への仕事の知らせに変える。役割どうしの依頼と返事は Aurora の mailbox に
 * 書き、誰がどの session に書けるかは Aurora の行の決まりが守る。dispatcher はそれを Temporal に渡すだけで、中身を読まない。
 * workflow が無ければ始め、あれば知らせる。workflow の ID は session ごとに一つなので、何度知らせても session は一つ。
 */
export class Dispatcher {
  readonly #options: DispatcherOptions;
  readonly #signalled = new Map<string, number>();

  constructor(options: DispatcherOptions) {
    this.#options = options;
  }

  async tick(): Promise<number> {
    const now = (this.#options.now ?? Date.now)();
    const quiet = this.#options.quietMs ?? 30_000;
    for (const [id, at] of this.#signalled) if (now - at >= quiet) this.#signalled.delete(id);
    let sent = 0;
    for (const role of this.#options.roles) {
      let ids: readonly string[];
      try {
        ids = await this.#options.claimable(role);
      } catch (error) {
        this.#options.log?.("could not list sessions with work", { role, error: String(error) });
        continue;
      }
      for (const sessionId of ids) {
        if (this.#signalled.has(sessionId)) continue;
        try {
          const args: [SessionWorkflowInput] = [{ sessionId, role, ...(this.#options.timeouts === undefined ? {} : { timeouts: this.#options.timeouts }) }];
          await this.#options.client(role).workflow.signalWithStart("sessionWorkflow", {
            workflowId: workflowIdOf(sessionId),
            taskQueue: controlQueueOf(role),
            args,
            signal: SIGNALS.work,
            signalArgs: [],
            priority: dispatchOf(role, sessionId),
          });
          this.#signalled.set(sessionId, now);
          sent++;
        } catch (error) {
          this.#options.log?.("could not signal a session", { role, sessionId, error: String(error) });
        }
      }
    }
    return sent;
  }
}
