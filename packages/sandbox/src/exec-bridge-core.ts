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
  const say = (line: string) => io.stderr.write(`${line.slice(0, 300)}\n`);
  const stdin = new PassThrough();
  io.stdin.pipe(stdin);
  try {
    const socket = await exec.exec(target.namespace, target.pod, target.container, [...target.command], io.stdout, io.stderr, stdin, false, (status) => {
      if (status.status !== "Success") say(`exec into ${target.namespace}/${target.pod} ended: ${status.message ?? status.reason ?? status.status ?? "unknown"}`);
      finish(status.status === "Success" ? 0 : 1);
    });
    // status の前に閉じたなら、Pod や node が消えたか、API サーバーが接続を切った。
    socket.on("close", () => {
      if (!done) say(`exec into ${target.namespace}/${target.pod} closed before the daemon finished`);
      finish(1);
    });
    socket.on("error", (error: unknown) => {
      say(`exec into ${target.namespace}/${target.pod} dropped: ${messageOf(error)}`);
      finish(1);
    });
  } catch (error) {
    // 理由を stderr に書く。pi-env の Connection は起動の誤りに stderr の終わりを添えるので、権限の不足や Pod の不在がログに出る。
    say(`exec into ${target.namespace}/${target.pod} failed: ${messageOf(error)}`);
    finish(1);
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
