import type { Readable, Writable } from "node:stream";
import { PassThrough } from "node:stream";
import type { V1Status } from "@kubernetes/client-node";

/** @kubernetes/client-node の Exec のうち、ここで使う形。テストでは偽物を渡す。 */
export interface ExecLike {
  exec(
    namespace: string,
    pod: string,
    container: string,
    command: string[],
    stdout: Writable,
    stderr: Writable,
    stdin: Readable,
    tty: boolean,
    status: (status: V1Status) => void,
  ): Promise<{ on(event: "close" | "error", listener: (...args: unknown[]) => void): unknown }>;
}

/**
 * exec で sandboxd につなぎ、終わったら exit を一度だけ呼ぶ。daemon が終われば status が届き、Pod や node が消えて
 * websocket が切れたときは status が来ないので、close と error でも非 0 で終える。終わらないと、その上のツール呼び出しが返らない。
 */
export async function bridge(
  exec: ExecLike,
  target: { readonly namespace: string; readonly pod: string; readonly container: string; readonly command: readonly string[] },
  io: { readonly stdin: Readable; readonly stdout: Writable; readonly stderr: Writable },
  exit: (code: number) => void,
): Promise<void> {
  let done = false;
  const finish = (code: number) => {
    if (done) return;
    done = true;
    exit(code);
  };
  const stdin = new PassThrough();
  io.stdin.pipe(stdin);
  try {
    const socket = await exec.exec(target.namespace, target.pod, target.container, [...target.command], io.stdout, io.stderr, stdin, false, (status) =>
      finish(status.status === "Success" ? 0 : 1),
    );
    socket.on("close", () => finish(1));
    socket.on("error", () => finish(1));
  } catch {
    finish(1);
  }
}
