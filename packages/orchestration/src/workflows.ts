// session の workflow。Temporal の worker が束ねて動かすので、決定的な処理だけを書き、Node の module と時計を使わない。
// 一つの session に一つの workflow があり、仕事の知らせを受けると、その session を動かす activity を役割の task queue に出す。
// 仕事が無い間は activity を出さないので、役割の worker を一つも占めない。
import {
  ActivityCancellationType,
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  ChildWorkflowCancellationType,
  executeChild,
  ParentClosePolicy,
  condition,
  ContinueAsNew,
  continueAsNew,
  defineQuery,
  defineSignal,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
  upsertSearchAttributes,
  workflowInfo,
} from "@temporalio/workflow";
import { controlQueueOf, dispatchOf, QUERIES, SEARCH_ATTRIBUTES, SIGNALS, taskQueueOf, workflowIdOf, type ControlActivities, type DriveInput, type DriveResult, type SessionState } from "./names.ts";
import type { Notice } from "./notices.ts";

/** 仕事の知らせ。dispatcher は、allowlist から決めた作業の session のリポジトリも添える。 */
export const workSignal = defineSignal<[{ readonly repo?: string }?]>(SIGNALS.work);
export const pauseSignal = defineSignal<[string?]>(SIGNALS.pause);
export const resumeSignal = defineSignal(SIGNALS.resume);
export const stopSignal = defineSignal<[string?]>(SIGNALS.stop);
export const stateQuery = defineQuery<{ state: SessionState; drives: number; reason?: string }>(QUERIES.state);

export interface SessionWorkflowInput {
  readonly sessionId: string;
  readonly role: string;
  /** 作業の session のリポジトリ。dispatcher が allowlist から決め、公平に配る鍵と検索の属性にする。 */
  readonly repo?: string;
  /** continue-as-new で引き継ぐ。 */
  readonly pending?: boolean;
  readonly paused?: boolean;
  /** 止めている間に Aurora の session に付けた印。continue-as-new で引き継ぐ。 */
  readonly held?: boolean;
  readonly drives?: number;
  /** heartbeat が途切れたとみなすまでの秒数と、試し直すまでの最初の秒数。試験では短くする。 */
  readonly timeouts?: { readonly heartbeatSeconds?: number; readonly retrySeconds?: number };
}

/** continue-as-new の前に動かす回数の上限。履歴が長くなりすぎないようにする。 */
const DRIVES_PER_RUN = 200;

export async function sessionWorkflow(input: SessionWorkflowInput): Promise<string> {
  // 作業の session のリポジトリ。始めたときに渡されなかった run も、dispatcher の知らせで受け取って覚え、continue-as-new で引き継ぐ。
  let repo = input.repo;
  const driveActivity = () => proxyActivities<{ drive(input: DriveInput): Promise<DriveResult> }>({
    taskQueue: taskQueueOf(input.role),
    // 長いツール呼び出しも一つの activity の中で動く。worker の生存は heartbeat で見る。
    startToCloseTimeout: "6 hours",
    heartbeatTimeout: `${input.timeouts?.heartbeatSeconds ?? 90} seconds`,
    // キャンセルは activity が session を閉じ終えるまで待つ。閉じる前に別の worker が開くと、lease の token が古い書き込みを拒む。
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    retry: { initialInterval: `${input.timeouts?.retrySeconds ?? 5} seconds`, backoffCoefficient: 2, maximumInterval: "5 minutes" },
    priority: dispatchOf(input.role, input.sessionId, repo),
  }).drive;

  // 止められたか落ちて閉じる前に、Aurora の session に始め直さない印を付ける。dispatcher の Pod が受ける制御の activity。
  const { park } = proxyActivities<ControlActivities>({ startToCloseTimeout: "1 minute", retry: { maximumInterval: "1 minute", maximumAttempts: 10 } });
  const parkBeforeClosing = () => park({ sessionId: input.sessionId }).catch(() => undefined);

  // 待ちの途中で continue-as-new する道は、あとから足した。前の版のコードで動き始めた run の履歴を新しいコードで読み直すと、
  // 前の版が何もしなかった workflow task で continue-as-new か activity のキャンセルを出し、履歴と食い違って止まる。run の初めに
  // 一度だけ印を確かめ、印の無い run は前の版の動きを続ける。
  const rollWhileWaiting = patched("continue-as-new-while-waiting");
  const suggested = () => rollWhileWaiting && workflowInfo().continueAsNewSuggested;
  // 止めている間も Aurora の session に印を付け、KEDA の仕事にも dispatcher の知らせの先にも数えない。これもあとから足した道なので、
  // 印の無い run は前の版の動きを続ける。
  const holdWhilePaused = patched("park-while-paused");
  let held = input.held ?? false;
  // 書いた値と今の状態が合うまで印を書き直す道も、あとから足した。印の無い run は、前の版どおり一度だけ書く。
  const parkUntilMatches = holdWhilePaused && patched("park-until-matches");
  // 印を書けなかったときに間を空けて試し直す道も、あとから足した。印の無い run は、前の版どおりすぐに試し直す。
  const parkBackoff = parkUntilMatches && patched("park-backoff");
  // 待ちの間に resume か pause が届いて書く値が要らなくなったら起きる道も、あとから足した。
  const backoffWakes = parkBackoff && patched("park-backoff-wakes");
  let parkFailures = 0;

  let pending = input.pending ?? true;
  let paused = input.paused ?? false;
  let stopped: string | undefined;
  let drives = input.drives ?? 0;
  let state: SessionState = "waiting";
  let reason: string | undefined;
  let current: CancellationScope | undefined;
  // 動いている activity に運用者がキャンセルを送ったか。キャンセルは activity が閉じ終えるまで待つので、その間に resume が
  // 届いても、送った時点で止めたことを覚えておく。
  let cancelled: boolean;

  const mark = (next: SessionState) => {
    state = next;
    upsertSearchAttributes({ [SEARCH_ATTRIBUTES.state]: [next] });
  };
  upsertSearchAttributes({ [SEARCH_ATTRIBUTES.role]: [input.role], [SEARCH_ATTRIBUTES.session]: [input.sessionId], ...(repo === undefined ? {} : { [SEARCH_ATTRIBUTES.repo]: [repo] }) });

  setHandler(workSignal, (work) => {
    pending = true;
    // 知らせでリポジトリを覚えると検索の属性の command を出す。前の版の worker が処理した知らせの履歴を読み直しても食い違わない
    // よう patched で囲む。dispatcher は二つの Pod を順に入れ替えるので、新しい Pod の知らせを古い Pod の worker が処理しうる。
    if (repo === undefined && typeof work?.repo === "string" && patched("learn-repo-from-work")) {
      repo = work.repo;
      upsertSearchAttributes({ [SEARCH_ATTRIBUTES.repo]: [repo] });
    }
  });
  // 運用者が止める。動いている activity にはキャンセルを送り、session を閉じさせる。次の resume まで仕事を出さない。
  setHandler(pauseSignal, (why) => {
    paused = true;
    reason = why;
    if (current !== undefined) cancelled = true;
    current?.cancel();
  });
  setHandler(resumeSignal, () => {
    paused = false;
    reason = undefined;
  });
  setHandler(stopSignal, (why) => {
    stopped = why ?? "stopped";
    if (current !== undefined) cancelled = true;
    current?.cancel();
  });
  setHandler(stateQuery, () => ({ state, drives, ...(reason === undefined ? {} : { reason }) }));

  try {
    for (;;) {
      mark(paused ? "paused" : "waiting");
      // 止めたら印を付け、続けたら外す。印を付けている間に pause か resume が届くこともあるので、書いた値を held に写し、違えば
      // もう一度書く。書けなければ held を変えず、次の回に試し直す。止められたらすぐ抜ける。印を一度で書けたときは、前の版と
      // 同じ command の並びになる。
      if (holdWhilePaused && !parkUntilMatches && paused !== held) {
        await park({ sessionId: input.sessionId, parked: paused }).catch(() => undefined);
        held = paused;
      }
      while (parkUntilMatches && paused !== held && stopped === undefined) {
        const want = paused;
        const failure = await park({ sessionId: input.sessionId, parked: want }).then(
          () => undefined,
          (error: unknown) => error,
        );
        if (failure !== undefined) {
          if (!parkBackoff) break;
          // その task queue の役割の session でなければ、何度書いても書けない。印をあきらめて、今の状態を held に写す。
          if (failure instanceof ActivityFailure && failure.cause instanceof ApplicationFailure && failure.cause.type === "ForeignSession") {
            held = want;
            break;
          }
          // ほかの落ちは、Aurora が戻るのを待つ。間を一分から倍にして三十分までにし、止められたらすぐ起きる。
          parkFailures++;
          await condition(() => stopped !== undefined || (backoffWakes && paused !== want), `${Math.min(30, 2 ** Math.min(parkFailures - 1, 5))} minutes`);
          break;
        }
        parkFailures = 0;
        held = want;
        // 照会に今の状態を返す。検索の属性は次の回に書き直す。
        state = paused ? "paused" : "waiting";
      }
      // 止めている間も、配られない activity を待つ間も、dispatcher の仕事の知らせは履歴に積もる。履歴が長くなれば、待ちの途中
      // でも continue-as-new で履歴を新しくする。放っておくと Temporal の履歴の上限で workflow が終わらされ、誰にも知らされない。
      await condition(() => stopped !== undefined || (!paused && pending) || suggested() || (holdWhilePaused && paused !== held));
      // 印を書けずに待ったあとも、履歴が長くなっていれば continue-as-new する。
      if (holdWhilePaused && paused !== held && stopped === undefined && !(parkBackoff && suggested())) continue;
      if (stopped !== undefined) break;
      if (suggested()) {
        await continueAsNew<typeof sessionWorkflow>({ ...input, ...(repo === undefined ? {} : { repo }), pending, paused, held, drives });
      }
      pending = false;
      mark("queued");
      let result: DriveResult | undefined;
      // activity が配られずに待つ間に履歴が長くなれば、activity を止めて continue-as-new する。止めた activity は session を閉じて
      // から終わるので、新しい run がすぐに続きから配る。
      let rolled = false;
      cancelled = false;
      const watcher = new CancellationScope();
      const watching = watcher
        .run(() => condition(suggested))
        .then(
          () => {
            rolled = true;
            cancelled = true;
            current?.cancel();
          },
          () => undefined,
        );
      try {
        current = new CancellationScope();
        const drive = driveActivity();
        result = await current.run(() => drive({ sessionId: input.sessionId, role: input.role }));
      } catch (error) {
        // pause と stop で止めたときだけ続ける。そのほかの落ちは activity の retry が尽きたもので、workflow を落として履歴に残す。
        // キャンセルを送ったあとは、Temporal は activity を試し直さないので、その間に Pod が止まって引き継ぎの誤りで終わった
        // activity も、止めたものとして続ける。
        if (!cancelled) throw error;
      } finally {
        current = undefined;
        watcher.cancel();
        await watching;
      }
      drives++;
      if (rolled) pending = true;
      if (result?.outcome === "closed") break;
      // 縮める Pod が手放した session は、すぐに次の activity を出して別の worker に配る。
      if (result?.outcome === "busy" || result?.outcome === "handed-off") pending = true;
      // activity の間に運用者が止めていれば、continue-as-new より先に閉じる。新しい run は止めたことを知らないので、
      // continue-as-new すると止めた session がまた動く。
      if (stopped !== undefined) break;
      if (drives % DRIVES_PER_RUN === 0 || workflowInfo().continueAsNewSuggested) {
        await continueAsNew<typeof sessionWorkflow>({ ...input, ...(repo === undefined ? {} : { repo }), pending, paused, held, drives });
      }
    }
  } catch (error) {
    if (isCancellation(error)) {
      mark("stopped");
      // ops cancel や、task のグラフの親が閉じたときのキャンセルも、止めたのと同じく始め直さない。キャンセルされた scope の
      // 中では activity を出せないので、キャンセルの届かない scope で印を付ける。
      await CancellationScope.nonCancellable(() => parkBeforeClosing());
      throw error;
    }
    // continue-as-new は投げて新しい run に移るので、落ちではない。印を付けずにそのまま投げる。
    if (error instanceof ContinueAsNew) throw error;
    // 落ちた session は ops reset で戻すまで動かさない。dispatcher の見回りが閉じる前の印を外さないよう、先に stopped にする。
    // 検索の属性の command が増えるので、落ちる途中で読み直す前の版の run と食い違わないよう patched で囲む。
    if (patched("stopped-before-park")) mark("stopped");
    await parkBeforeClosing();
    throw error;
  }
  mark("stopped");
  // 運用者が止めた session は、仕事が残っていても動かさない。Aurora で閉じた session は印が要らない。
  if (stopped !== undefined) await parkBeforeClosing();
  return stopped ?? "closed";
}

/** task のグラフの一つ。after に書いた ID の session がすべて終わってから始める。 */
export interface GraphStep {
  readonly id: string;
  readonly sessionId: string;
  readonly role: string;
  readonly after?: readonly string[];
}

export interface GraphResult {
  /** 終わった step と、その session の workflow の結果。 */
  readonly done: Readonly<Record<string, string>>;
  /** 落ちた step と理由。落ちた step のあとに続く step は始めない。 */
  readonly failed: Readonly<Record<string, string>>;
  readonly skipped: readonly string[];
}

/**
 * task のグラフ。依存の無い step の session を子の workflow として並べて始め、終わった step のあとに続く step を始め、結果を
 * まとめて返す。子の session の workflow は、親が閉じたらキャンセルを受けて session を閉じる。親をキャンセルすれば、動いている
 * 子と、その session を動かしている activity にもキャンセルが伝わる。子は親と同じ役割の namespace に置く。
 */
export async function taskGraphWorkflow(input: { readonly steps: readonly GraphStep[]; readonly timeouts?: SessionWorkflowInput["timeouts"] }): Promise<GraphResult> {
  const ids = new Set(input.steps.map((s) => s.id));
  for (const step of input.steps) for (const dep of step.after ?? []) if (!ids.has(dep)) throw ApplicationFailure.nonRetryable(`step ${step.id} waits for an unknown step ${dep}`, "BadGraph");
  const done: Record<string, string> = {};
  const failed: Record<string, string> = {};
  const running = new Map<string, Promise<void>>();
  const blocked = (step: GraphStep) => (step.after ?? []).some((d) => d in failed);
  const ready = (step: GraphStep) => !(step.id in done) && !(step.id in failed) && !running.has(step.id) && (step.after ?? []).every((d) => d in done);
  for (;;) {
    for (const step of input.steps) {
      if (!ready(step) || blocked(step)) continue;
      const child = executeChild(sessionWorkflow, {
        workflowId: workflowIdOf(step.sessionId),
        taskQueue: controlQueueOf(step.role),
        args: [{ sessionId: step.sessionId, role: step.role, ...(input.timeouts === undefined ? {} : { timeouts: input.timeouts }) }],
        // 親が閉じたら、子は session を閉じてから止まる。
        parentClosePolicy: ParentClosePolicy.REQUEST_CANCEL,
        cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
      }).then(
        (result) => {
          done[step.id] = result;
        },
        (error: unknown) => {
          if (isCancellation(error)) throw error;
          failed[step.id] = error instanceof Error ? error.message : String(error);
        },
      );
      running.set(step.id, child.finally(() => running.delete(step.id)));
    }
    if (running.size === 0) break;
    await Promise.race(running.values());
  }
  const skipped = input.steps.filter((s) => !(s.id in done) && !(s.id in failed)).map((s) => s.id);
  return { done, failed, skipped };
}

export const settleSignal = defineSignal<[string?]>("settle");

/**
 * 前の版の wait_for_human は、知らせの文を content に入れて待ちを始めていた。その待ちは版を上げたあとも動いているので、文は
 * 使わず、key の human:<repo>#<番号> と待った長さから unanswered の知らせに読み替える。読み替えられない待ちは知らせを持たず、
 * dispatcher が断る。
 */
function legacyNotice(key: string, timeoutSeconds: number): Notice | undefined {
  const match = /^human:(.+)#(\d+)$/.exec(key);
  if (match === null) return undefined;
  return { kind: "unanswered", repo: match[1]!, number: Number(match[2]), hours: Math.max(1, Math.round(timeoutSeconds / 3600)) };
}

/**
 * 外の承認や webhook を期限付きで待つ。settle の signal が来れば終わり、来ないまま期限が来たら、決めた session の mailbox に
 * 知らせを書いて別の処理に分ける。tenets の PR の人間の承認、CI の結果、レビューの返事を待つのに使う。
 */
export async function deadlineWorkflow(input: { readonly key: string; readonly timeoutSeconds: number; readonly onTimeout: { readonly sessionId: string; readonly notice?: Notice } }): Promise<"settled" | "expired"> {
  let settledBy: string | undefined;
  setHandler(settleSignal, (by) => {
    settledBy = by ?? "settled";
  });
  const settled = await condition(() => settledBy !== undefined, `${input.timeoutSeconds} seconds`);
  if (settled) return "settled";
  const { notify } = proxyActivities<ControlActivities>({ startToCloseTimeout: "1 minute", retry: { maximumInterval: "1 minute" } });
  // 同じ key は、前の待ちが終わればまた待てる。知らせの ID は待ちの一回ごとに分け、二度目の期限の知らせを一度目の ID に
  // 重ねて落とさない。
  await notify({ sessionId: input.onTimeout.sessionId, requestId: `deadline:${input.key}:${workflowInfo().runId}`, notice: input.onTimeout.notice ?? legacyNotice(input.key, input.timeoutSeconds) });
  return "expired";
}

/** 定期実行の一回。Agent の schedules の cron で Temporal の Schedule が始め、役割の session の mailbox に依頼を書く。 */
export async function scheduledWorkflow(input: { readonly schedule: string; readonly sessionId: string; readonly task: string }): Promise<void> {
  const { notify } = proxyActivities<ControlActivities>({ startToCloseTimeout: "1 minute", retry: { maximumInterval: "1 minute" } });
  await notify({ sessionId: input.sessionId, requestId: `schedule:${input.schedule}:${workflowInfo().workflowId}`, notice: { kind: "scheduled", task: input.task } });
}
