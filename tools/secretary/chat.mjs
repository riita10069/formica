#!/usr/bin/env node
// secretary と CLI で話す。kubectl port-forward で secretary の Pod の loopback の入口に届き、自分の ServiceAccount
// formica-secretary-<小文字の login> の、audience が formica-secretary の token で名乗る。token は一時間で切れ、五十分ごとに作り直す。
//
//   node tools/secretary/chat.mjs [--as <GitHub login>] [--context formica] [--namespace formica]
//
// 一行が一つの発言。空行で終わる複数行の発言は、行末に \ を書いて続ける。Ctrl-D で終わる。
/* global fetch, setInterval, setTimeout */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback;
};
const context = flag("context", "formica");
const namespace = flag("namespace", "formica");
const login = flag("as", process.env.FORMICA_SECRETARY_LOGIN) ?? execFileSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8" }).trim();
if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) throw new Error(`${login} is not a GitHub login`);
const kubectl = (args) => execFileSync("kubectl", ["--context", context, "-n", namespace, ...args], { encoding: "utf8" }).trim();

let token = "";
const renew = () => {
  token = kubectl(["create", "token", `formica-secretary-${login.toLowerCase()}`, "--audience", "formica-secretary", "--duration", "1h"]);
};
renew();
setInterval(renew, 50 * 60_000).unref();

// port-forward は手元の 127.0.0.1 の空いた口にだけ開く。
const forward = spawn("kubectl", ["--context", context, "-n", namespace, "port-forward", "--address", "127.0.0.1", "deploy/formica-secretary", ":8790"], { stdio: ["ignore", "pipe", "inherit"] });
const port = await new Promise((resolve, reject) => {
  let seen = "";
  forward.stdout.on("data", (chunk) => {
    seen += chunk.toString();
    const match = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(seen);
    if (match !== null) resolve(Number(match[1]));
  });
  forward.on("exit", (code) => reject(new Error(`kubectl port-forward exited with ${code}`)));
});
const base = `http://127.0.0.1:${port}/messages`;
const call = async (url, init = {}) => {
  const response = await fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}`, "content-type": "application/json" } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${response.status}: ${body.error ?? "the gateway refused"}`);
  return body;
};

const show = (message) => {
  const who = message.kind === "user" ? "you" : "secretary";
  process.stdout.write(`\r\x1b[2K${who} (${message.date.slice(0, 16).replace("T", " ")}): ${message.text}\n`);
};
const recent = await call(base);
for (const message of recent.messages) show(message);
let cursor = recent.next;
let closed = false;

const lines = createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
let pending = "";
lines.on("line", (line) => {
  if (line.endsWith("\\")) {
    pending += `${line.slice(0, -1)}\n`;
    return;
  }
  const text = `${pending}${line}`.trim();
  pending = "";
  if (text === "") return lines.prompt();
  call(base, { method: "POST", body: JSON.stringify({ text, id: randomUUID() }) })
    .catch((error) => process.stdout.write(`could not send: ${error.message}\n`))
    .finally(() => lines.prompt());
});
lines.on("close", () => {
  closed = true;
  forward.kill();
  process.exit(0);
});
lines.prompt();

// 話す人の発言はこの画面にもう出ているので、secretary の発言だけを出す。ほかの画面から送った発言は、届いた順に出す。
while (!closed) {
  try {
    const found = await call(`${base}?after=${cursor}&wait=25`);
    for (const message of found.messages) if (message.kind !== "user") show(message);
    cursor = found.next;
    if (found.messages.some((m) => m.kind !== "user")) lines.prompt(true);
  } catch (error) {
    process.stdout.write(`\r\x1b[2Kwaiting for the secretary: ${error.message}\n`);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}
