import { gzipSync } from "node:zlib";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { callerToken, startCredentialProxy } from "../src/credential-proxy.ts";

const servers: Server[] = [];
afterEach(() => Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve())))));
const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
const url = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** 届いた要求の道と Authorization と本文を書き残す upstream の偽物。 */
async function upstream(): Promise<{ url: string; seen: { path: string; authorization: string | undefined; body: string }[] }> {
  const seen: { path: string; authorization: string | undefined; body: string }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (c: Buffer) => (body += c.toString("utf8")));
    request.on("end", () => {
      seen.push({ path: request.url ?? "", authorization: request.headers.authorization, body });
      response.writeHead(200, { "content-type": "application/json", "set-cookie": "x=1" }).end('{"ok":true}');
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: url(server), seen };
}

// token の値で ServiceAccount を決める偽の TokenReview。
const accounts: Record<string, string> = {
  "builder-sa": "system:serviceaccount:formica:formica-builder",
  "pm-sa": "system:serviceaccount:formica:formica-pm",
  "sandbox-sa": "system:serviceaccount:formica-sandbox:formica-sandbox",
  "other-ns": "system:serviceaccount:default:formica-builder",
};
const verifier = { verify: (token: string) => Promise.resolve(accounts[token] === undefined ? undefined : { username: accounts[token] }) };
const secrets = (role: string) => ({
  get: (name: string) => {
    const values: Record<string, Record<string, string>> = { builder: { "github-token": "builder-app-token" }, pm: { "github-token": "pm-app-token", "slack-bot-token": "xoxb-pm" } };
    const value = values[role]?.[name];
    return value === undefined ? Promise.reject(new Error(`no ${name}`)) : Promise.resolve(value);
  },
});

async function proxy() {
  const github = await upstream();
  const git = await upstream();
  const slack = await upstream();
  const server = await startCredentialProxy({ upstreams: { github: github.url, git: git.url, slack: slack.url }, secrets, verifier, port: 0 });
  servers.push(server);
  return { base: url(server), github, git, slack };
}

describe("the credential proxy", () => {
  it("speaks to GitHub as the role that called it, so the role's process never holds the App's token", async () => {
    const p = await proxy();
    const answer = await fetch(`${p.base}/github/repos/acme/web/issues?state=open`, { headers: { authorization: "Bearer builder-sa", cookie: "steal=1" } });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("set-cookie")).toBeNull();
    expect(p.github.seen).toEqual([{ path: "/repos/acme/web/issues?state=open", authorization: "Bearer builder-app-token", body: "" }]);
  });

  it("lets git push through with the role's App, reading the ServiceAccount token from git's Basic header", async () => {
    const p = await proxy();
    const basic = `Basic ${Buffer.from("x-access-token:builder-sa").toString("base64")}`;
    const push = `${pkt(`${"0".repeat(40)} ${"a".repeat(40)} refs/heads/formica/issue-7\0report-status`)}0000PACK`;
    const answer = await fetch(`${p.base}/git/acme/web.git/git-receive-pack`, { method: "POST", headers: { authorization: basic, "content-type": "application/x-git-receive-pack-request" }, body: push });
    expect(answer.status).toBe(200);
    expect(p.git.seen[0]).toEqual({ path: "/acme/web.git/git-receive-pack", authorization: `Basic ${Buffer.from("x-access-token:builder-app-token").toString("base64")}`, body: push });
    // main への push は、builder でも通さない。
    const main = `${pkt(`${"0".repeat(40)} ${"a".repeat(40)} refs/heads/main\0report-status`)}0000PACK`;
    expect((await fetch(`${p.base}/git/acme/web.git/git-receive-pack`, { method: "POST", headers: { authorization: basic }, body: main })).status).toBe(403);
    expect(p.git.seen).toHaveLength(1);
    // gzip で送られた要求も、解いてから確かめる。
    const zipped = gzipSync(Buffer.from(main));
    expect((await fetch(`${p.base}/git/acme/web.git/git-receive-pack`, { method: "POST", headers: { authorization: basic, "content-encoding": "gzip" }, body: zipped })).status).toBe(403);
    // 大きな push の前に git が送る、flush だけの確かめの要求は通す。
    expect((await fetch(`${p.base}/git/acme/web.git/git-receive-pack`, { method: "POST", headers: { authorization: basic }, body: "0000" })).status).toBe(200);
    expect(p.git.seen).toHaveLength(2);
  });

  it("streams a large push to GitHub after checking only its commands, byte for byte", async () => {
    // formica#15: 本文を丸ごと読むと、大きな push で proxy が memory の上限で落ちた。
    const p = await proxy();
    const basic = `Basic ${Buffer.from("x-access-token:builder-sa").toString("base64")}`;
    const pack = Buffer.alloc(8 * 1024 * 1024, 7);
    const push = Buffer.concat([Buffer.from(`${pkt(`${"0".repeat(40)} ${"a".repeat(40)} refs/heads/formica/issue-7\0report-status`)}0000`), pack]);
    // 命令と pack を細かく分けて送り、頭を読む区切りが chunk の境目とずれても通ることを見る。
    const pieces = [push.subarray(0, 10), push.subarray(10, 130), push.subarray(130)];
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = pieces.shift();
        if (next === undefined) controller.close();
        else controller.enqueue(new Uint8Array(next));
      },
    });
    const answer = await fetch(`${p.base}/git/acme/web.git/git-receive-pack`, { method: "POST", headers: { authorization: basic, "content-type": "application/x-git-receive-pack-request" }, body, duplex: "half" });
    expect(answer.status).toBe(200);
    expect(p.git.seen[0]!.body === push.toString("utf8")).toBe(true);
    // 大きくても、main への push は命令を見て断る。
    const main = Buffer.concat([Buffer.from(`${pkt(`${"0".repeat(40)} ${"a".repeat(40)} refs/heads/main\0report-status`)}0000`), pack]);
    expect((await fetch(`${p.base}/git/acme/web.git/git-receive-pack`, { method: "POST", headers: { authorization: basic }, body: main })).status).toBe(403);
    expect(p.git.seen).toHaveLength(1);
  });

  it("refuses anyone who is not a formica role, and a role without the credential for that service", async () => {
    const p = await proxy();
    expect((await fetch(`${p.base}/github/user`)).status).toBe(401);
    expect((await fetch(`${p.base}/github/user`, { headers: { authorization: "Bearer forged" } })).status).toBe(401);
    // sandbox や別の namespace の ServiceAccount は、名前が似ていても役割ではない。
    expect((await fetch(`${p.base}/github/user`, { headers: { authorization: "Bearer sandbox-sa" } })).status).toBe(401);
    expect((await fetch(`${p.base}/github/user`, { headers: { authorization: "Bearer other-ns" } })).status).toBe(401);
    // builder は Slack の token を持たないので、Slack には名乗らせない。PM は名乗れる。
    expect((await fetch(`${p.base}/slack/chat.postMessage`, { method: "POST", headers: { authorization: "Bearer builder-sa" }, body: "{}" })).status).toBe(403);
    expect((await fetch(`${p.base}/slack/chat.postMessage`, { method: "POST", headers: { authorization: "Bearer pm-sa" }, body: "{}" })).status).toBe(200);
    expect(p.slack.seen.map((s) => s.authorization)).toEqual(["Bearer xoxb-pm"]);
    expect(p.github.seen).toEqual([]);
    expect((await fetch(`${p.base}/elsewhere`, { headers: { authorization: "Bearer builder-sa" } })).status).toBe(404);
  });

  it("reads the caller's token from Bearer or from the password of git's Basic header only", () => {
    expect(callerToken("Bearer abc")).toBe("abc");
    expect(callerToken(`Basic ${Buffer.from("x-access-token:abc").toString("base64")}`)).toBe("abc");
    expect(callerToken(`Basic ${Buffer.from("nopassword").toString("base64")}`)).toBeUndefined();
    expect(callerToken("token abc")).toBeUndefined();
    expect(callerToken(undefined)).toBeUndefined();
  });
});
