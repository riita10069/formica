import { randomUUID } from "node:crypto";
import type { Client } from "@temporalio/client";
import type { temporal } from "@temporalio/proto";
// @temporalio/proto は CommonJS なので、Node の ESM からは default で読む。
import protos from "@temporalio/proto";
import Long from "long";
import { repoOfDesk, SEARCH_ATTRIBUTES, SIGNALS, workflowIdOf, type SessionState } from "./names.ts";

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
  /**
   * 一つの滞りか落ちを指す印。run と、滞っている activity とその回で決める。直ってからまた起きれば別の印になるので、見張りは
   * 同じ滞りを一度だけ、新しい滞りはまた知らせる。
   */
  readonly episode?: string;
}

/** 印に入れてよい形。run の ID と activity の ID は formica の workflow が決めるが、形の決まったものだけを入れる。 */
const EPISODE_PART = /^[A-Za-z0-9._-]{1,64}$/;
/** 別の worker が lease を持っているときと、停止スイッチが入っているときの誤り。どちらも落ちではないので、試し直しの滞りに数えない。 */
const HANDOFF_FAILURES = new Set(["SessionBusyError", "SessionHaltedError"]);
const part = (value: unknown) => (typeof value === "string" && EPISODE_PART.test(value) ? value : "?");

/**
 * formica が付けた session の名前か。役割の会話は役割の名前そのもの、作業の session は <役割>-<リポジトリ>-<Issue>-<task> で、
 * リポジトリは固定層の allowlist にあるもの。形だけを確かめると、単語を _ や . でつないだ名前で、役割のコードが triage の会話に
 * 指示を書ける。
 */
function formicaSessionName(sessionId: string, role: string, repos: readonly string[]): boolean {
  if (sessionId === role) return true;
  if (!sessionId.startsWith(`${role}-`)) return false;
  return repoOfDesk(sessionId, repos) !== undefined;
}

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
   * 履歴から落ちたところを追う。activity の落ちと workflow の落ちを、起きた順に event の ID と一緒に返す。event の ID は reset の地点に
   * 渡せる。reset はその前に終えた最後の workflow task に寄せて戻す。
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
   * 落ちた workflow を、指定した地点からやり直す。地点を省けば、最初の落ちより前に終えた最後の workflow task から。Temporal が戻せる
   * のは workflow task を終えた event だけなので、failures が返す落ちの event の ID を渡されたら、その地点までに終えた最後の
   * workflow task に寄せる。寄せないと、Temporal は workflow task の境目でないと断る。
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
    const point = eventId === undefined ? (before.at(-1) ?? completed.at(-1)) : completed.filter((id) => id <= eventId).at(-1);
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
      const found = await this.inspect(row.sessionId, thresholdMs, now);
      if (found !== undefined && found.kind !== "failed") stuck.push(found);
    }
    return stuck;
  }

  /**
   * 一つの session の workflow を読み、滞留していればその種類を、落ちていれば failed を返す。workflow が無いか読めなければ
   * undefined を返す。見張りは Aurora にある session ごとにこれを呼び、役割が作った偽の workflow は読まない。
   */
  async inspect(sessionId: string, thresholdMs: number, now = Date.now()): Promise<StuckSession | { readonly sessionId: string; readonly kind: "failed"; readonly reason: string; readonly episode?: string } | undefined> {
    const described = await this.#client.workflow.getHandle(workflowIdOf(sessionId)).describe().catch(() => undefined);
    if (described === undefined) return undefined;
    // ops reset は新しい run を作るので、戻したあとにまた落ちれば別の印になる。
    const run = part(described.runId);
    // 実行の期限で Temporal が終わらせた workflow も、落ちたものとして知らせる。dispatcher は閉じた workflow を始め直さないので、
    // 知らせなければ誰も気づかない。運用者が終わらせた workflow は知らせない。
    if (["FAILED", "TIMED_OUT"].includes(described.status.name)) return { sessionId, kind: "failed", reason: described.status.name.toLowerCase(), episode: run };
    if (described.status.name !== "RUNNING") return undefined;
    for (const activity of described.raw.pendingActivities ?? []) {
      const scheduled = activity.scheduledTime?.seconds === undefined || activity.scheduledTime.seconds === null ? undefined : Number(activity.scheduledTime.seconds) * 1000;
      const beat = activity.lastHeartbeatTime?.seconds === undefined || activity.lastHeartbeatTime.seconds === null ? undefined : Number(activity.lastHeartbeatTime.seconds) * 1000;
      const started = activity.lastStartedTime?.seconds === undefined || activity.lastStartedTime.seconds === null ? undefined : Number(activity.lastStartedTime.seconds) * 1000;
      // 待ちは配られるのを待ち始めた時刻で、途切れは始まった時刻で、試し直しは activity で分ける。試し直しの回ごとに印を
      // 変えると、同じ滞りを回のたびに知らせてしまう。
      const id = part(activity.activityId);
      if (started === undefined && scheduled !== undefined && now - scheduled > thresholdMs) return { sessionId, kind: "waiting", reason: `waiting for a worker for ${Math.round((now - scheduled) / 1000)} s`, episode: `${run}:${id}:${scheduled}` };
      // 試し直しても前の回の heartbeat の時刻は消えないので、今の回が始まった時刻より古い heartbeat は数えない。
      const alive = started === undefined ? undefined : Math.max(beat ?? 0, started);
      if (alive !== undefined && now - alive > thresholdMs) return { sessionId, kind: "silent", reason: `no heartbeat for ${Math.round((now - alive) / 1000)} s`, episode: `${run}:${id}:${started}` };
      if ((activity.attempt ?? 1) > 5 && !HANDOFF_FAILURES.has(activity.lastFailure?.applicationFailureInfo?.type ?? "")) return { sessionId, kind: "retrying", reason: `retried ${activity.attempt} times`, episode: `${run}:${id}` };
    }
    return undefined;
  }

}

/** 見張りの選び方。Aurora の session から始め、一回に読む数を絞り、続きは次の回に読む。 */
export interface PatrolOptions {
  readonly thresholdMs: number;
  readonly now?: number;
  /** Aurora にある、その役割の開いている session の名前。名前の順に並べる。 */
  readonly sessions: (role: string) => Promise<readonly string[]>;
  /** 一回に役割ごとに読む workflow の数。既定は二百。 */
  readonly batch?: number;
  /** 回をまたいで、役割ごとにどこまで読んだかを覚える。 */
  readonly cursor?: Map<string, number>;
  /** 回をまたいで、届けた知らせの ID と、役割ごとに新しく知らせた時刻を覚える。 */
  readonly memory?: { readonly told: Set<string>; readonly sent: Map<string, number[]> };
  /** 役割ごとに一時間に新しく知らせる数の上限。既定は十。越えた分は、役割ごとに一時間に一つのまとめの知らせにする。 */
  readonly perHour?: number;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
  /** 固定層の allowlist のリポジトリ。作業の session の名前がこのどれかのものでなければ、triage に知らせない。 */
  readonly repos?: () => readonly string[];
}

/**
 * 多数の session を見張る一回。役割ごとに、滞留している session と落ちた session を探し、まだ知らせていないものを triage の
 * session に障害として知らせる。triage はほかの障害と同じく、調べる Issue を立てる。同じ滞りと同じ落ちの知らせは一度だけで、
 * 直ってからまた滞るか落ちれば、また知らせる。
 *
 * 役割は自分の namespace の writer なので、workflow を始めて落とし、検索の属性と失敗の文を好きに書ける。見張りは Temporal の
 * 検索からではなく、Aurora にあるその役割の session から始め、その session の workflow だけを読むので、偽の workflow を
 * いくら作っても、本物の session の滞留を検索の窓から押し出せない。一回に読む数は絞り、続きは次の回に読むので、役割が自分の
 * session の行を増やしても、知らせが遅れるだけで消えはしない。知らせの文には役割の書いた文を入れない。一つの役割の見張りが
 * 落ちても、ほかの役割の見張りは続ける。
 */
export async function patrol(
  ops: (role: string) => SessionOps,
  roles: readonly string[],
  notify: (input: { readonly requestId: string; readonly content: string }) => Promise<unknown>,
  options: PatrolOptions,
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

async function patrolRole(ops: SessionOps, role: string, notify: (input: { readonly requestId: string; readonly content: string }) => Promise<unknown>, options: PatrolOptions): Promise<number> {
  let sent = 0;
  // 知らせの文は、同じ知らせの ID なら毎回同じにする。mailbox は同じ ID の別の中身を断るので、分や回数を入れると二回目の
  // 見張りから断られる。一つの知らせが断られても、残りの知らせは続ける。
  // 役割は自分の session の行を好きなだけ作れるので、知らせを session ごとに出し続けると、一つの役割が triage を障害の知らせで
  // 埋められる。新しく知らせるのは役割ごとに一時間に perHour までにし、越えたら役割ごとに一時間に一つのまとめの知らせにする。
  // 数えるのは dispatcher ごとなので、二つ動く dispatcher からは合わせて二倍まで届く。同じ知らせは mailbox の ID で一つになる。
  const now = options.now ?? Date.now();
  const limit = options.perHour ?? 10;
  let flooded = false;
  const tell = async (requestId: string, content: string) => {
    if (options.memory?.told.has(requestId) === true) return;
    const recent = (options.memory?.sent.get(role) ?? []).filter((at) => now - at < 3_600_000);
    if (options.memory !== undefined && recent.length >= limit) {
      flooded = true;
      return;
    }
    try {
      // 上限に数えるのは、新しく届いた知らせだけにする。dispatcher を起動し直したあとに出し直した知らせは、mailbox が同じ
      // ものとして捨てるので数えない。前の版が別の文で同じ ID の知らせを書いていれば、もう知らせたものとして扱う。
      const delivered = await notify({ requestId, content });
      options.memory?.told.add(requestId);
      if (delivered === "duplicate") return;
      options.memory?.sent.set(role, [...recent, now]);
      sent++;
    } catch (error) {
      if ((error as { type?: unknown }).type === "MailboxIdTaken") {
        options.memory?.told.add(requestId);
        return;
      }
      options.log?.("telling triage failed", { requestId, error: String(error) });
    }
  };
  // session の名前も役割が付けられる。空白や記号で文を書いた名前は知らせず、知らせる名前も名前として括って渡す。
  const names = (await options.sessions(role)).filter((sessionId) => {
    if (formicaSessionName(sessionId, role, options.repos?.() ?? [])) return true;
    options.log?.("a session name is not one formica makes; not telling triage", { role, length: sessionId.length });
    return false;
  });
  const batch = Math.max(1, options.batch ?? 200);
  const from = names.length === 0 ? 0 : (options.cursor?.get(role) ?? 0) % names.length;
  const picked = names.length <= batch ? names : [...names.slice(from), ...names.slice(0, from)].slice(0, batch);
  options.cursor?.set(role, names.length === 0 ? 0 : (from + picked.length) % names.length);
  for (const sessionId of picked) {
    const found = await ops.inspect(sessionId, options.thresholdMs, options.now);
    if (found === undefined) continue;
    const episode = found.episode === undefined ? "" : `:${found.episode}`;
    if (found.kind === "failed") await tell(`patrol:failed:${sessionId}${episode}`, `formica's ${role} session \`${sessionId}\` failed. Find where with ops failures, fix the cause, then reset it with ops reset.`);
    else await tell(`patrol:stuck:${sessionId}:${found.kind}${episode}`, `formica's ${role} session \`${sessionId}\` is stuck: it ${STUCK_TEXT[found.kind]}. Find out why with ops stuck, ops failures and the Temporal history, and fix the cause.`);
  }
  if (flooded) {
    const requestId = `patrol:many:${role}:${Math.floor(now / 3_600_000)}`;
    try {
      await notify({ requestId, content: `More of formica's ${role} sessions are stuck or failed than the patrol reports one by one in an hour. List them with ops stuck and ops failures for the ${role} role, and look for one cause behind them.` });
      sent++;
    } catch (error) {
      options.log?.("telling triage failed", { requestId, error: String(error) });
    }
  }
  return sent;
}
