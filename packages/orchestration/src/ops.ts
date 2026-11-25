import { randomUUID } from "node:crypto";
import type { Client } from "@temporalio/client";
import type { temporal } from "@temporalio/proto";
// @temporalio/proto は CommonJS なので、Node の ESM からは default で読む。
import protos from "@temporalio/proto";
import Long from "long";
import { SEARCH_ATTRIBUTES, SIGNALS, workflowIdOf, type SessionState } from "./names.ts";

/** 横断で探した一つの session。 */
export interface SessionRow {
  readonly sessionId: string;
  readonly status: string;
  readonly state?: SessionState;
  readonly startedAt?: Date;
}

/** 検索の条件。どれも省ける。 */
export interface SessionQuery {
  readonly role?: string;
  readonly state?: SessionState;
  readonly repo?: string;
  /** Temporal の実行の状態。Running、Failed、Completed、Canceled、Terminated。 */
  readonly status?: string;
}

const quote = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;

/** 検索の条件を Temporal の visibility の問い合わせにする。値は引用し、利用者の入力を問い合わせの文として読ませない。 */
export function visibilityQuery(query: SessionQuery): string {
  const parts: string[] = [];
  if (query.role !== undefined) parts.push(`${SEARCH_ATTRIBUTES.role} = ${quote(query.role)}`);
  if (query.state !== undefined) parts.push(`${SEARCH_ATTRIBUTES.state} = ${quote(query.state)}`);
  if (query.repo !== undefined) parts.push(`${SEARCH_ATTRIBUTES.repo} = ${quote(query.repo)}`);
  if (query.status !== undefined) parts.push(`ExecutionStatus = ${quote(query.status)}`);
  parts.push(`WorkflowType = "sessionWorkflow"`);
  return parts.join(" AND ");
}

/** 滞留の種類。見張りの知らせは種類だけで書き、分や回数のように毎回変わる値は入れない。 */
export type StuckKind = "waiting" | "silent" | "retrying";

export interface StuckSession {
  readonly sessionId: string;
  readonly kind: StuckKind;
  /** 運用者に見せる、時間や回数を含む理由。 */
  readonly reason: string;
}

/** formica が付ける session の名前の形。役割、リポジトリ、番号を - と : でつなぐ。 */
const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const STUCK_TEXT: Record<StuckKind, string> = {
  waiting: "has waited for a worker longer than the threshold",
  silent: "has sent no heartbeat for longer than the threshold",
  retrying: "keeps being retried",
};

/**
 * 運用者の操作。session の workflow を探し、止め、続け、終わらせ、まとめて操作し、落ちたところを追い、指定した地点からやり直す。
 * 役割ごとの namespace の client で呼ぶので、運用者の権限は namespace ごとに与えられる。
 */
export class SessionOps {
  readonly #client: Client;

  constructor(client: Client) {
    this.#client = client;
  }

  async search(query: SessionQuery, limit = 200): Promise<SessionRow[]> {
    const rows: SessionRow[] = [];
    for await (const w of this.#client.workflow.list({ query: visibilityQuery(query) })) {
      const attributes = w.searchAttributes as Record<string, unknown[] | undefined>;
      const state = attributes[SEARCH_ATTRIBUTES.state]?.[0] as SessionState | undefined;
      // session は workflow の ID から取る。検索の属性は namespace の writer なら誰でも書けるので、名指しには使わない。
      if (!w.workflowId.startsWith("session:")) continue;
      rows.push({ sessionId: w.workflowId.slice("session:".length), status: w.status.name, ...(state === undefined ? {} : { state }), startedAt: w.startTime });
      if (rows.length >= limit) break;
    }
    return rows;
  }

  pause(sessionId: string, reason: string): Promise<void> {
    return this.#client.workflow.getHandle(workflowIdOf(sessionId)).signal(SIGNALS.pause, reason);
  }

  resume(sessionId: string): Promise<void> {
    return this.#client.workflow.getHandle(workflowIdOf(sessionId)).signal(SIGNALS.resume);
  }

  /** session を閉じて workflow を終える。動いている activity は session を閉じ終えてから止まる。 */
  stop(sessionId: string, reason: string): Promise<void> {
    return this.#client.workflow.getHandle(workflowIdOf(sessionId)).signal(SIGNALS.stop, reason);
  }

  /** workflow をキャンセルする。子の workflow と動いている activity にもキャンセルが伝わる。 */
  async cancel(sessionId: string): Promise<void> {
    await this.#client.workflow.getHandle(workflowIdOf(sessionId)).cancel();
  }

  /**
   * 検索で選んだ session にまとめて操作を掛ける。Temporal の batch の操作として、server の側で一つずつ流す。操作の ID を返す。
   */
  async batch(query: SessionQuery, operation: "pause" | "resume" | "stop" | "cancel" | "terminate", reason: string): Promise<string> {
    const jobId = `formica-${operation}-${randomUUID()}`;
    const request: temporal.api.workflowservice.v1.IStartBatchOperationRequest = {
      namespace: this.#client.options.namespace,
      jobId,
      reason,
      visibilityQuery: visibilityQuery(query),
    };
    if (operation === "cancel") request.cancellationOperation = {};
    else if (operation === "terminate") request.terminationOperation = {};
    else {
      const signal = operation === "pause" ? SIGNALS.pause : operation === "resume" ? SIGNALS.resume : SIGNALS.stop;
      request.signalOperation = { signal, ...(operation === "resume" ? {} : { input: { payloads: [this.#client.options.loadedDataConverter.payloadConverter.toPayload(reason)] } }) };
    }
    await this.#client.workflowService.startBatchOperation(request);
    return jobId;
  }

  /** batch の操作が終わったか。 */
  async batchDone(jobId: string): Promise<boolean> {
    const described = await this.#client.workflowService.describeBatchOperation({ namespace: this.#client.options.namespace, jobId });
    return described.state === protos.temporal.api.enums.v1.BatchOperationState.BATCH_OPERATION_STATE_COMPLETED;
  }

  /**
   * 履歴から落ちたところを追う。activity の落ちと workflow の落ちを、起きた順に event の ID と一緒に返す。event の ID は reset の地点に使う。
   */
  async failures(sessionId: string): Promise<{ eventId: number; kind: string; message: string; at?: Date }[]> {
    const history = await this.#client.workflow.getHandle(workflowIdOf(sessionId)).fetchHistory();
    const found: { eventId: number; kind: string; message: string; at?: Date }[] = [];
    for (const event of history.events ?? []) {
      const failure = event.activityTaskFailedEventAttributes?.failure ?? event.workflowExecutionFailedEventAttributes?.failure ?? event.workflowTaskFailedEventAttributes?.failure;
      if (failure === undefined || failure === null) continue;
      const kind = event.activityTaskFailedEventAttributes !== undefined && event.activityTaskFailedEventAttributes !== null ? "activity" : event.workflowExecutionFailedEventAttributes ? "workflow" : "workflow-task";
      found.push({ eventId: Number(event.eventId), kind, message: failure.message ?? "", ...(event.eventTime?.seconds === undefined || event.eventTime.seconds === null ? {} : { at: new Date(Number(event.eventTime.seconds) * 1000) }) });
    }
    return found;
  }

  /**
   * 落ちた workflow を、指定した workflow task の地点からやり直す。地点を省けば、最初の落ちより前に終えた最後の workflow task から。
   * session の中身は Pi Durable の checkpoint から続くので、Temporal は session をまたぐ流れだけをやり直す。新しい run の ID を返す。
   */
  async reset(sessionId: string, reason: string, eventId?: number): Promise<string> {
    const handle = this.#client.workflow.getHandle(workflowIdOf(sessionId));
    const history = await handle.fetchHistory();
    const events = history.events ?? [];
    const completed = events.filter((e) => e.workflowTaskCompletedEventAttributes !== undefined && e.workflowTaskCompletedEventAttributes !== null).map((e) => Number(e.eventId));
    // 省けば、最初の落ちより前に終えた最後の workflow task に戻す。落ちたあとの地点に戻すと、同じ落ちをもう一度読み直す。
    const failed = events.find((e) => (e.activityTaskFailedEventAttributes ?? e.workflowExecutionFailedEventAttributes ?? e.workflowTaskFailedEventAttributes) != null);
    const before = failed === undefined ? completed : completed.filter((id) => id < Number(failed.eventId));
    const point = eventId ?? before.at(-1) ?? completed.at(-1);
    if (point === undefined) throw new Error(`the session ${sessionId} has no point to reset to`);
    const described = await handle.describe();
    const result = (await this.#client.workflowService.resetWorkflowExecution({
      namespace: this.#client.options.namespace,
      workflowExecution: { workflowId: workflowIdOf(sessionId), runId: described.runId },
      reason,
      workflowTaskFinishEventId: Long.fromNumber(point),
      requestId: randomUUID(),
    })) as temporal.api.workflowservice.v1.IResetWorkflowExecutionResponse;
    return result.runId ?? "";
  }

  /**
   * 滞留している session。activity が配られずに待っている時間か、heartbeat が途切れている時間が threshold を越えたもの。運用の
   * 見張りがこれを triage に障害として渡す。
   */
  async stuck(query: SessionQuery, thresholdMs: number, now = Date.now()): Promise<StuckSession[]> {
    const stuck: StuckSession[] = [];
    for (const row of await this.search({ ...query, status: "Running" })) {
      // 一つの workflow が読めなくても、ほかの session の見張りは続ける。
      const described = await this.#client.workflow.getHandle(workflowIdOf(row.sessionId)).describe().catch(() => undefined);
      if (described === undefined) continue;
      for (const activity of described.raw.pendingActivities ?? []) {
        const scheduled = activity.scheduledTime?.seconds === undefined || activity.scheduledTime.seconds === null ? undefined : Number(activity.scheduledTime.seconds) * 1000;
        const beat = activity.lastHeartbeatTime?.seconds === undefined || activity.lastHeartbeatTime.seconds === null ? undefined : Number(activity.lastHeartbeatTime.seconds) * 1000;
        const started = activity.lastStartedTime?.seconds === undefined || activity.lastStartedTime.seconds === null ? undefined : Number(activity.lastStartedTime.seconds) * 1000;
        if (started === undefined && scheduled !== undefined && now - scheduled > thresholdMs) stuck.push({ sessionId: row.sessionId, kind: "waiting", reason: `waiting for a worker for ${Math.round((now - scheduled) / 1000)} s` });
        else if (started !== undefined && now - (beat ?? started) > thresholdMs) stuck.push({ sessionId: row.sessionId, kind: "silent", reason: `no heartbeat for ${Math.round((now - (beat ?? started)) / 1000)} s` });
        else if ((activity.attempt ?? 1) > 5) stuck.push({ sessionId: row.sessionId, kind: "retrying", reason: `retried ${activity.attempt} times` });
      }
    }
    return stuck;
  }
}

/**
 * 多数の session を見張る一回。役割ごとに、滞留している session と落ちた session を探し、まだ知らせていないものを triage の
 * session に障害として知らせる。triage はほかの障害と同じく、調べる Issue を立てる。同じ session の同じ種類の知らせは一度だけ。
 *
 * 役割は自分の namespace の writer なので、workflow を始めて落とし、検索の属性と失敗の文を好きに書ける。知らせるのは、Aurora に
 * その役割の session としてある session だけにし、知らせの文には役割の書いた文を入れない。入れると dispatcher を通して、
 * 役割が triage に好きな依頼を書けてしまう。一つの役割の見張りが落ちても、ほかの役割の見張りは続ける。
 */
export async function patrol(
  ops: (role: string) => SessionOps,
  roles: readonly string[],
  notify: (input: { readonly requestId: string; readonly content: string }) => Promise<void>,
  options: { readonly thresholdMs: number; readonly now?: number; readonly known: (role: string, sessionId: string) => Promise<boolean>; readonly log?: (message: string, fields?: Record<string, unknown>) => void },
): Promise<number> {
  let sent = 0;
  for (const role of roles) {
    try {
      sent += await patrolRole(ops(role), role, notify, options);
    } catch (error) {
      options.log?.("patrolling a role failed", { role, error: String(error) });
    }
  }
  return sent;
}

async function patrolRole(
  ops: SessionOps,
  role: string,
  notify: (input: { readonly requestId: string; readonly content: string }) => Promise<void>,
  options: { readonly thresholdMs: number; readonly now?: number; readonly known: (role: string, sessionId: string) => Promise<boolean>; readonly log?: (message: string, fields?: Record<string, unknown>) => void },
): Promise<number> {
  let sent = 0;
  // 知らせの文は、同じ知らせの ID なら毎回同じにする。mailbox は同じ ID の別の中身を断るので、分や回数を入れると二回目の
  // 見張りから断られる。一つの知らせが断られても、残りの知らせは続ける。
  const tell = async (requestId: string, content: string) => {
    try {
      await notify({ requestId, content });
      sent++;
    } catch (error) {
      options.log?.("telling triage failed", { requestId, error: String(error) });
    }
  };
  // session の名前も役割が付けられる。空白や記号で文を書いた名前は知らせず、知らせる名前も名前として括って渡す。
  const reportable = async (sessionId: string) => {
    if (!SESSION_NAME.test(sessionId)) {
      options.log?.("a session name is not one formica makes; not telling triage", { role, length: sessionId.length });
      return false;
    }
    return options.known(role, sessionId);
  };
  for (const s of await ops.stuck({ role }, options.thresholdMs, options.now)) {
    if (!(await reportable(s.sessionId))) continue;
    await tell(`patrol:stuck:${s.sessionId}:${s.kind}`, `formica's ${role} session \`${s.sessionId}\` is stuck: it ${STUCK_TEXT[s.kind]}. Find out why with ops stuck, ops failures and the Temporal history, and fix the cause.`);
  }
  for (const f of await ops.search({ role, status: "Failed" }, 50)) {
    if (!(await reportable(f.sessionId))) continue;
    await tell(`patrol:failed:${f.sessionId}`, `formica's ${role} session \`${f.sessionId}\` failed. Find where with ops failures, fix the cause, then reset it with ops reset.`);
  }
  return sent;
}
