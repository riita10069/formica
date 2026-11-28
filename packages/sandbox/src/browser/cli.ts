// sandbox の中のブラウザに一つの操作を送り、答えを JSON で標準出力に書く。ブラウザが動いていなければ起動する。
// harness の browser の道具と、rig の browser の probe と、固定層の playbook の script がこれを呼ぶ。
// 使い方: node cli.ts '<操作の JSON>'。状態の置き場は FORMICA_BROWSER_DIR、無ければ作業ツリーごとの /tmp の下。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { browserDir } from "./protocol.ts";

const dir = process.env.FORMICA_BROWSER_DIR ?? browserDir(process.cwd());
const socket = join(dir, "browser.sock");

function send(body: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, path: "/", method: "POST", headers: { "content-type": "application/json" }, timeout: timeoutMs }, (res) => {
      let out = "";
      res.on("data", (c: Buffer) => (out += c.toString("utf8")));
      res.on("end", () => resolve(out));
    });
    req.on("timeout", () => req.destroy(new Error(`the browser did not answer in ${timeoutMs} ms`)));
    req.on("error", reject);
    req.end(body);
  });
}

async function ensureDaemon(): Promise<void> {
  if (existsSync(socket)) {
    try {
      await send(JSON.stringify({ action: "console" }), 5_000);
      return;
    } catch {
      // 止まったブラウザの socket が残っている。起動し直す。
    }
  }
  mkdirSync(dir, { recursive: true });
  const log = openSync(join(dir, "browser.log"), "a");
  const daemon = fileURLToPath(new URL("./daemon.ts", import.meta.url));
  spawn(process.execPath, [daemon, dir, process.cwd()], { detached: true, stdio: ["ignore", log, log] }).unref();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    if (!existsSync(socket)) continue;
    try {
      await send(JSON.stringify({ action: "console" }), 5_000);
      return;
    } catch {
      // まだ受け付けていない。
    }
  }
  throw new Error(`the browser did not start; see ${join(dir, "browser.log")}`);
}

const input = process.argv[2];
if (input === undefined) {
  process.stderr.write("usage: cli.ts '<action json>'\n");
  process.exit(2);
}
try {
  JSON.parse(input);
  await ensureDaemon();
  process.stdout.write(`${await send(input, 60_000)}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error), problems: { console: [], errors: [], failedRequests: [] } })}\n`);
  process.exit(1);
}
