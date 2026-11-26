import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { Connection } from "@temporalio/client";
import { namespaceOf, SEARCH_ATTRIBUTES } from "./names.ts";

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

/**
 * 試験と手元のための Temporal の dev server。役割ごとの namespace と検索の属性を作って起動する。本番は Helm の chart で
 * cluster に置き、同じ namespace と属性を manifest で作る。試験では task queue を一つの partition にし、配る順を決まったものにする。
 */
export async function startDevServer(roles: readonly string[], options: { readonly prefix?: string; readonly dynamicConfig?: readonly string[] } = {}): Promise<{ address: string; stop(): Promise<void> }> {
  const port = await freePort();
  const args = ["server", "start-dev", "--headless", "--ip", "127.0.0.1", "--port", String(port), "--log-level", "error", "--dynamic-config-value", "matching.enableFairness=true", "--dynamic-config-value", "matching.numTaskqueueReadPartitions=1", "--dynamic-config-value", "matching.numTaskqueueWritePartitions=1"];
  for (const value of options.dynamicConfig ?? []) args.push("--dynamic-config-value", value);
  for (const role of roles) args.push("--namespace", namespaceOf(role, options.prefix));
  for (const name of Object.values(SEARCH_ATTRIBUTES)) args.push("--search-attribute", `${name}=Keyword`);
  const child: ChildProcess = spawn("temporal", args, { stdio: "ignore" });
  const address = `127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const connection = await Connection.connect({ address, connectTimeout: 1_000 });
      await connection.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) {
        child.kill("SIGKILL");
        throw new Error(`the Temporal dev server did not start: ${String(error)}`, { cause: error });
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  return {
    address,
    stop: () =>
      new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.kill("SIGTERM");
      }),
  };
}
