// session の workflow。Temporal の worker が束ねて動かすので、決定的な処理だけを書き、Node の module と時計を使わない。
// 一つの session に一つの workflow があり、仕事の知らせを受けると、その session を動かす activity を役割の task queue に出す。
// 仕事が無い間は activity を出さないので、役割の worker を一つも占めない。
import {
  ActivityCancellationType,
  CancellationScope,
  condition,
  continueAsNew,
  defineQuery,
  defineSignal,
  isCancellation,
  proxyActivities,
  setHandler,
  upsertSearchAttributes,
  workflowInfo,
} from "@temporalio/workflow";
import { dispatchOf, QUERIES, SEARCH_ATTRIBUTES, SIGNALS, taskQueueOf, type DriveInput, type DriveResult, type SessionState } from "./names.ts";

export const workSignal = defineSignal(SIGNALS.work);
export const pauseSignal = defineSignal<[string?]>(SIGNALS.pause);
export const resumeSignal = defineSignal(SIGNALS.resume);
export const stopSignal = defineSignal<[string?]>(SIGNALS.stop);
export const stateQuery = defineQuery<{ state: SessionState; drives: number; reason?: string }>(QUERIES.state);

export interface SessionWorkflowInput {
  readonly sessionId: string;
  readonly role: string;
  /** continue-as-new で引き継ぐ。 */
  readonly pending?: boolean;
  readonly paused?: boolean;
  readonly drives?: number;
  /** heartbeat が途切れたとみなすまでの秒数と、試し直すまでの最初の秒数。試験では短くする。 */
  readonly timeouts?: { readonly heartbeatSeconds?: number; readonly retrySeconds?: number };
}

/** continue-as-new の前に動かす回数の上限。履歴が長くなりすぎないようにする。 */
const DRIVES_PER_RUN = 200;

export async function sessionWorkflow(input: SessionWorkflowInput): Promise<string> {
  const dispatch = dispatchOf(input.role, input.sessionId);
  const { drive } = proxyActivities<{ drive(input: DriveInput): Promise<DriveResult> }>({
    taskQueue: taskQueueOf(input.role),
    // 長いツール呼び出しも一つの activity の中で動く。worker の生存は heartbeat で見る。
    startToCloseTimeout: "6 hours",
    heartbeatTimeout: `${input.timeouts?.heartbeatSeconds ?? 90} seconds`,
    // キャンセルは activity が session を閉じ終えるまで待つ。閉じる前に別の worker が開くと、lease の token が古い書き込みを拒む。
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
    retry: { initialInterval: `${input.timeouts?.retrySeconds ?? 5} seconds`, backoffCoefficient: 2, maximumInterval: "5 minutes" },
    priority: dispatch,
  });

  let pending = input.pending ?? true;
  let paused = input.paused ?? false;
  let stopped: string | undefined;
  let drives = input.drives ?? 0;
  let state: SessionState = "waiting";
  let reason: string | undefined;
  let current: CancellationScope | undefined;

  const mark = (next: SessionState) => {
    state = next;
    upsertSearchAttributes({ [SEARCH_ATTRIBUTES.state]: [next] });
  };
  upsertSearchAttributes({ [SEARCH_ATTRIBUTES.role]: [input.role], [SEARCH_ATTRIBUTES.session]: [input.sessionId], ...(dispatch.fairnessKey.includes("/") ? { [SEARCH_ATTRIBUTES.repo]: [dispatch.fairnessKey] } : {}) });

  setHandler(workSignal, () => {
    pending = true;
  });
  // 運用者が止める。動いている activity にはキャンセルを送り、session を閉じさせる。次の resume まで仕事を出さない。
  setHandler(pauseSignal, (why) => {
    paused = true;
    reason = why;
    current?.cancel();
  });
  setHandler(resumeSignal, () => {
    paused = false;
    reason = undefined;
  });
  setHandler(stopSignal, (why) => {
    stopped = why ?? "stopped";
    current?.cancel();
  });
  setHandler(stateQuery, () => ({ state, drives, ...(reason === undefined ? {} : { reason }) }));

  try {
    for (;;) {
      mark(paused ? "paused" : "waiting");
      await condition(() => stopped !== undefined || (!paused && pending));
      if (stopped !== undefined) break;
      pending = false;
      mark("queued");
      let result: DriveResult | undefined;
      try {
        current = new CancellationScope();
        result = await current.run(() => drive({ sessionId: input.sessionId, role: input.role }));
      } catch (error) {
        // pause と stop で止めたときだけ続ける。そのほかの落ちは activity の retry が尽きたもので、workflow を落として履歴に残す。
        if (!isCancellation(error) || (stopped === undefined && !paused)) throw error;
      } finally {
        current = undefined;
      }
      drives++;
      if (result?.outcome === "closed") break;
      if (result?.outcome === "busy") pending = true;
      if (drives % DRIVES_PER_RUN === 0 || workflowInfo().continueAsNewSuggested) {
        await continueAsNew<typeof sessionWorkflow>({ ...input, pending, paused, drives });
      }
    }
  } catch (error) {
    if (isCancellation(error)) {
      mark("stopped");
      throw error;
    }
    throw error;
  }
  mark("stopped");
  return stopped ?? "closed";
}
