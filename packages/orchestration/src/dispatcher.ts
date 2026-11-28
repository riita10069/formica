import { WorkflowExecutionAlreadyStartedError, type Client } from "@temporalio/client";
import { WorkflowIdReusePolicy } from "@temporalio/common";
import { controlQueueOf, dispatchOf, QUERIES, repoOfDesk, SIGNALS, workflowIdOf } from "./names.ts";
import type { SessionWorkflowInput } from "./workflows.ts";

export interface DispatcherOptions {
  /** 役割ごとの namespace の client。dispatcher だけが、すべての役割の namespace に signal を送れる。 */
  readonly client: (role: string) => Client;
  readonly roles: readonly string[];
  /** 仕事があり、どの worker も持っていない session。Aurora の mailbox と眠りの期限から決まる。 */
  /**
   * 仕事があり、どの worker も持っていない session。exclude には静かな間隔の中で知らせたばかりの session を渡す。一回に読む数を
   * 絞っても、知らせた session を外して次の session を読むので、待つ session が多くても新しい session に知らせが届く。
   */
  readonly claimable: (role: string, exclude: readonly string[]) => Promise<readonly string[]>;
  /** 同じ session に続けて知らせない間隔。知らせた workflow が activity を出し、worker が lease を取るまでの間。 */
  readonly quietMs?: number;
  readonly now?: () => number;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
  readonly timeouts?: SessionWorkflowInput["timeouts"];
  /** 閉じた workflow の session に、始め直さない印を付ける。印のある session は claimable に出てこない。 */
  readonly park?: (role: string, sessionId: string) => Promise<void>;
  /** allowlist のリポジトリ。作業の session のリポジトリを決め、リポジトリごとに公平に配る。 */
  readonly repos?: () => readonly string[];
}

/**
 * Aurora の mailbox と眠りの期限を、session の workflow への仕事の知らせに変える。役割どうしの依頼と返事は Aurora の mailbox に
 * 書き、誰がどの session に書けるかは Aurora の行の決まりが守る。dispatcher はそれを Temporal に渡すだけで、中身を読まない。
 * workflow が無ければ始め、あれば知らせる。workflow の ID は session ごとに一つなので、何度知らせても session は一つ。
 *
 * 閉じた workflow は始め直さない。落ちた session を新しい run で始めると、同じ落ちを繰り返し、見張りが同じ障害を run ごとに
 * 知らせ、ops reset が落ちた run ではなく新しい run を戻す。運用者が止めた session も、仕事が残っていれば動き直してしまう。
 * 落ちた session は ops reset で戻す。
 */
export class Dispatcher {
  readonly #options: DispatcherOptions;
  readonly #signalled = new Map<string, number>();
  /** 役割ごとに、印の付いた session をどこまで見直したか。 */
  readonly #reviveFrom = new Map<string, string>();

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
        ids = await this.#options.claimable(role, [...this.#signalled.keys()]);
      } catch (error) {
        this.#options.log?.("could not list sessions with work", { role, error: String(error) });
        continue;
      }
      for (const sessionId of ids) {
        if (this.#signalled.has(sessionId)) continue;
        try {
          const repo = repoOfDesk(sessionId, this.#options.repos?.() ?? [])?.repo;
          const signalArgs: unknown[] = repo === undefined ? [] : [{ repo }];
          const args: [SessionWorkflowInput] = [{ sessionId, role, ...(repo === undefined ? {} : { repo }), ...(this.#options.timeouts === undefined ? {} : { timeouts: this.#options.timeouts }) }];
          await this.#options.client(role).workflow.signalWithStart("sessionWorkflow", {
            workflowId: workflowIdOf(sessionId),
            taskQueue: controlQueueOf(role),
            args,
            signal: SIGNALS.work,
            // 前の版で始まった workflow は入力にリポジトリを持たないので、知らせにも添える。
            signalArgs,
            priority: dispatchOf(role, sessionId, repo),
            workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
          });
          this.#signalled.set(sessionId, now);
          sent++;
        } catch (error) {
          // 閉じた workflow の session。始め直さず、印を付けて、KEDA の仕事にも次の知らせの先にも数えない。
          this.#signalled.set(sessionId, now);
          if (error instanceof WorkflowExecutionAlreadyStartedError) {
            await this.#options.park?.(role, sessionId).catch((parkError: unknown) => this.#options.log?.("could not park a session", { role, sessionId, error: String(parkError) }));
            continue;
          }
          this.#options.log?.("could not signal a session", { role, sessionId, error: String(error) });
        }
      }
    }
    return sent;
  }

  /**
   * 印の付いた session のうち、ops reset などで Temporal の workflow がまた動いているものの印を外す。外せば、また仕事の知らせを
   * 送り、KEDA も数える。見張りと同じく一分ごとに呼ぶ。
   */
  async revive(parked: (role: string, after: string, limit: number) => Promise<readonly string[]>, unpark: (sessionId: string) => Promise<void>, limit = 100): Promise<string[]> {
    const revived: string[] = [];
    for (const role of this.#options.roles) {
      // 一回に読む数は絞り、続きは次の回に読む。読み終えたら頭に戻る。印の付いた session がいくつあっても、どれも順に見直す。
      const after = this.#reviveFrom.get(role) ?? "";
      const page = await parked(role, after, limit).catch(() => [] as readonly string[]);
      this.#reviveFrom.set(role, page.length < limit ? "" : page.at(-1)!);
      for (const sessionId of page) {
        const handle = this.#options.client(role).workflow.getHandle(workflowIdOf(sessionId));
        const described = await handle.describe().catch(() => undefined);
        if (described?.status.name !== "RUNNING") continue;
        // 運用者が止めている session と、閉じる前に印を付けたばかりの session は、動いていても印を残す。読めなければ外さない。
        const state = await handle.query<{ state: string }>(QUERIES.state).catch(() => undefined);
        if (state === undefined || state.state === "paused" || state.state === "stopped") continue;
        await unpark(sessionId);
        // 読んでから外すまでの間に止められ、workflow が先に印を付けていれば、外した印をまた付ける。
        const after = await handle.query<{ state: string }>(QUERIES.state).catch(() => undefined);
        if (after === undefined || after.state === "paused" || after.state === "stopped") {
          await this.#options.park?.(role, sessionId);
          continue;
        }
        this.#signalled.delete(sessionId);
        revived.push(sessionId);
      }
    }
    return revived;
  }
}
