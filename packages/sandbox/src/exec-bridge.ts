// sandbox の Pod の中の sandboxd を、Kubernetes の exec でこのプロセスの標準入出力につなぐ。
// pi-env の Connection は daemon を標準入出力で話す command として起動するので、この script をその command にする。
// 使い方: node exec-bridge.ts <namespace> <pod> <container> -- <daemon> [args...]
import { PassThrough } from "node:stream";
import * as k8s from "@kubernetes/client-node";

const [namespace, pod, container, separator, ...command] = process.argv.slice(2);
if (namespace === undefined || pod === undefined || container === undefined || separator !== "--" || command.length === 0) {
  process.stderr.write("usage: exec-bridge <namespace> <pod> <container> -- <command...>\n");
  process.exit(2);
}

const config = new k8s.KubeConfig();
config.loadFromDefault();
const exec = new k8s.Exec(config);
const stdin = new PassThrough();
process.stdin.pipe(stdin);
// 終わりは status の知らせで判断する。daemon が終われば exec の status が届く。
await exec.exec(namespace, pod, container, command, process.stdout, process.stderr, stdin, false, (status) => {
  process.exit(status.status === "Success" ? 0 : 1);
});
