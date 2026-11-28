// sandbox の Pod の中の sandboxd を、Kubernetes の exec でこのプロセスの標準入出力につなぐ。
// pi-env の Connection は daemon を標準入出力で話す command として起動するので、この script をその command にする。
// 使い方: node exec-bridge.ts <namespace> <pod> <container> -- <daemon> [args...]
import * as k8s from "@kubernetes/client-node";
import { bridge } from "./exec-bridge-core.ts";

const [namespace, pod, container, separator, ...command] = process.argv.slice(2);
if (namespace === undefined || pod === undefined || container === undefined || separator !== "--" || command.length === 0) {
  process.stderr.write("usage: exec-bridge <namespace> <pod> <container> -- <command...>\n");
  process.exit(2);
}

const config = new k8s.KubeConfig();
config.loadFromDefault();
await bridge(new k8s.Exec(config), { namespace, pod, container, command }, { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }, (code) => process.exit(code));
