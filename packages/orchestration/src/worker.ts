import { fileURLToPath } from "node:url";
import { NativeConnection, Worker } from "@temporalio/worker";
import { taskQueueOf, type DriveInput, type DriveResult } from "./names.ts";

export interface RoleWorkerOptions {
  /** Temporal の frontend。cluster の中の ClusterIP の Service。 */
  readonly address: string;
  readonly namespace: string;
  readonly role: string;
  /** 渡せば activity を受ける。役割の Pod は activity だけを受ける。 */
  readonly activities?: { drive(input: DriveInput): Promise<DriveResult> };
  /** true なら workflow を進める。常に動く dispatcher の Pod が受け、役割の Pod が 0 でも workflow を進めて activity を積む。 */
  readonly workflows?: boolean;
  /** 一つの Pod が同時に動かす session の数。Agent の capacity から決める。 */
  readonly capacity?: number;
  /** 止めるときに、動いている activity が session を閉じ終えるのを待つ時間。 */
  readonly shutdownGraceMs?: number;
  /** 接続のたびに読む、projected ServiceAccount の token。Temporal の server の ClaimMapper が確かめる。 */
  readonly token?: () => string;
  readonly signal: AbortSignal;
  /** 止まる前に呼ぶ。開いている session を閉じて lease を手放し、別の worker に引き継ぐ。 */
  readonly beforeShutdown?: () => Promise<void>;
}

/**
 * 役割の task queue の worker。役割の Pod は session を動かす activity だけを受け、session の workflow は dispatcher の Pod が進める。
 * task queue は役割ごとに一つ。
 */
export async function runRoleWorker(options: RoleWorkerOptions): Promise<void> {
  const connection = await NativeConnection.connect({
    address: options.address,
    ...(options.token === undefined ? {} : { apiKey: options.token() }),
  });
  try {
    const worker = await Worker.create({
      connection,
      namespace: options.namespace,
      taskQueue: taskQueueOf(options.role),
      ...(options.workflows === true ? { workflowsPath: fileURLToPath(new URL("./workflows.ts", import.meta.url)) } : {}),
      ...(options.activities === undefined ? {} : { activities: options.activities }),
      // 空きが無ければ poll しないので、Temporal は空きのある worker にだけ配る。
      ...(options.capacity === undefined ? {} : { maxConcurrentActivityTaskExecutions: options.capacity }),
      shutdownGraceTime: options.shutdownGraceMs ?? 60_000,
    });
    const stop = () => {
      void (async () => {
        await options.beforeShutdown?.();
        worker.shutdown();
      })();
    };
    if (options.signal.aborted) stop();
    else options.signal.addEventListener("abort", stop, { once: true });
    // projected の token は kubelet が入れ替えるので、一定の間隔で読み直して接続に渡す。
    const refresh = options.token === undefined ? undefined : setInterval(() => void connection.setApiKey(options.token!()), 5 * 60_000);
    try {
      await worker.run();
    } finally {
      clearInterval(refresh);
    }
  } finally {
    await connection.close();
  }
}
