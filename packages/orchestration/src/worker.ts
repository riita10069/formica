import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NativeConnection, Worker } from "@temporalio/worker";
import { controlQueueOf, taskQueueOf, type ControlActivities, type DriveInput, type DriveResult } from "./names.ts";

/**
 * dispatcher の役割ごとの control の worker の上限。八つの役割の worker は一つの process と一つの DB の pool を分け合う。役割は
 * 自分の namespace に期限の workflow を好きなだけ始められるので、上限が無いと一つの役割の知らせが pool を埋め、ほかの役割の
 * 期限、定期実行、見張りが止まる。役割ごとに同時の数と一秒あたりの数を絞り、一つの役割が使えるのを pool の一部にする。
 */
export const CONTROL_LIMITS = { maxConcurrentActivityTaskExecutions: 4, maxActivitiesPerSecond: 10 } as const;

export interface RoleWorkerOptions {
  /** Temporal の frontend。cluster の中の ClusterIP の Service。 */
  readonly address: string;
  readonly namespace: string;
  readonly role: string;
  /** 渡せば session を動かす activity を受ける。役割の Pod は、役割の task queue でこれだけを受ける。 */
  readonly activities?: { drive(input: DriveInput): Promise<DriveResult> };
  /**
   * 渡せば、役割の control の task queue で workflow を進め、制御の activity を受ける。常に動く dispatcher の Pod が受け、役割の
   * Pod が 0 でも workflow を進めて activity を積み、期限や定期実行の知らせを mailbox に書く。
   */
  readonly control?: ControlActivities;
  /** 一つの Pod が同時に動かす session の数。Agent の capacity から決める。 */
  readonly capacity?: number;
  /** 止めるときに、動いている activity が session を閉じ終えるのを待つ時間。 */
  readonly shutdownGraceMs?: number;
  /** 接続のたびに読む、projected ServiceAccount の token。Temporal の server の ClaimMapper が確かめる。 */
  readonly token?: () => string;
  readonly signal: AbortSignal;
  /** 止まる前に呼ぶ。開いている session を閉じて lease を手放し、別の worker に引き継ぐ。 */
  readonly beforeShutdown?: () => Promise<void>;
  /** beforeShutdown が投げた誤りを書く。止める途中の誤りで process は落とさないが、黙って捨てもしない。 */
  readonly log?: (message: string, error: unknown) => void;
}

/**
 * 役割の task queue の worker。役割の Pod は session を動かす activity だけを受け、session の workflow は dispatcher の Pod が進める。
 * task queue は役割ごとに一つ。
 */
export async function runRoleWorker(options: RoleWorkerOptions): Promise<void> {
  const connection = await NativeConnection.connect({
    address: options.address,
    // token を渡すと SDK は TLS を既定で使う。cluster の中の frontend は TLS を使わず、NetworkPolicy で formica の Pod からだけ届く。
    ...(options.token === undefined ? {} : { apiKey: options.token(), tls: false }),
  });
  try {
    const control = options.control;
    const worker = await Worker.create({
      connection,
      namespace: options.namespace,
      taskQueue: control === undefined ? taskQueueOf(options.role) : controlQueueOf(options.role),
      // イメージは build のうちに束ねた workflow を持つ。手元と試験では、その場で束ねる。
      ...(control === undefined
        ? {}
        : process.env.FORMICA_WORKFLOW_BUNDLE !== undefined && existsSync(process.env.FORMICA_WORKFLOW_BUNDLE)
          ? { workflowBundle: { codePath: process.env.FORMICA_WORKFLOW_BUNDLE } }
          : { workflowsPath: fileURLToPath(new URL("./workflows.ts", import.meta.url)) }),
      ...(control !== undefined ? { activities: control } : options.activities === undefined ? {} : { activities: options.activities }),
      // 空きが無ければ poll しないので、Temporal は空きのある worker にだけ配る。
      ...(options.capacity === undefined ? {} : { maxConcurrentActivityTaskExecutions: options.capacity }),
      // dispatcher の Pod は役割の数だけ control の worker を持つ。既定は heap の大きさから cache を決め、worker ごとに V8 の
      // thread を持つので、役割が増えると Pod の memory を超える。workflow は信号を待つ間ほとんど眠るので、cache は小さくてよい。
      ...(control === undefined ? {} : { maxCachedWorkflows: 100, workflowThreadPoolSize: 1, ...CONTROL_LIMITS }),
      shutdownGraceTime: options.shutdownGraceMs ?? 60_000,
    });
    // 止める処理は、worker.run() が終わったあとも待つ。待たないと、呼び手が pool を閉じたあとに session の引き継ぎが走り、
    // lease を手放せず sandbox も眠らせられないまま process が終わる。
    let stopping: Promise<void> | undefined;
    const stop = () => {
      stopping = (async () => {
        // 先に新しい activity の poll をやめる。shutdown は動いている activity を期限まで待つので、そのあいだに session を引き継ぐ。
        // 引き継ぎを先にすると、その間も poll を続けて新しい session を受け取る。落ちたあとの worker は shutdown で投げる。止める
        // 知らせが遅れて届いても、process ごと落とさない。
        if (worker.getState() === "RUNNING") worker.shutdown();
        await options.beforeShutdown?.();
      })().catch((error: unknown) => options.log?.("handing off sessions before shutdown failed", error));
    };
    if (options.signal.aborted) stop();
    else options.signal.addEventListener("abort", stop, { once: true });
    // projected の token は kubelet が入れ替えるので、一定の間隔で読み直して接続に渡す。
    const refresh = options.token === undefined ? undefined : setInterval(() => void connection.setApiKey(options.token!()), 5 * 60_000);
    try {
      await worker.run();
    } finally {
      clearInterval(refresh);
      // keepRunning は同じ signal で worker を動かし直すので、終わった worker を止める知らせを残さない。
      options.signal.removeEventListener("abort", stop);
      await stopping;
    }
  } finally {
    await connection.close();
  }
}

/**
 * 役割の worker を、落ちても止めずに動かし直す。dispatcher は役割ごとに control の worker を持つので、一つの役割の worker が
 * 落ちて process ごと止まると、ほかのすべての役割の workflow も進まなくなる。Agent を消すと、その役割の namespace の権限は
 * dispatcher から外れ、その worker は拒まれ続けるが、ほかの役割は動き続ける。Agent を戻せば、次に動かし直したときにまた動く。
 */
export async function keepRunning(
  role: string,
  run: () => Promise<void>,
  options: { readonly signal: AbortSignal; readonly retryMs?: number; readonly log?: (message: string, fields?: Record<string, unknown>) => void },
): Promise<void> {
  while (!options.signal.aborted) {
    try {
      await run();
      if (options.signal.aborted) return;
      options.log?.("a role's worker stopped; starting it again", { role });
    } catch (error) {
      if (options.signal.aborted) return;
      options.log?.("a role's worker failed; starting it again", { role, error: String(error) });
    }
    // 待つ間だけ止める知らせを聞き、待ち終えたら外す。動かし直すたびに聞き手が signal に積もらないようにする。
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        options.signal.removeEventListener("abort", wake);
        resolve();
      }, options.retryMs ?? 60_000);
      options.signal.addEventListener("abort", wake, { once: true });
    });
  }
}
