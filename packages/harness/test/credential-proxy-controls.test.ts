import { createServer, type Server } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditRecord, FixedLayerRules } from "@formica/core";
import { startCredentialProxy, type ProxyGrants, type ProxyRevocation } from "../src/credential-proxy.ts";

const servers: Server[] = [];
afterEach(() => Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve())))));
const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
const url = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const SHA = "a".repeat(40);
const push = (ref: string) => `${pkt(`${"0".repeat(40)} ${SHA} ${ref}\0report-status`)}0000PACK`;
const basic = (token: string) => `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

/** 届いた要求を書き残し、決めた答えを返す upstream の偽物。 */
async function upstream(answer: (path: string, body: string) => { status: number; body: unknown } = () => ({ status: 200, body: { ok: true } })) {
  const seen: { method: string; path: string; authorization: string | undefined; body: string; session: string | undefined }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (c: Buffer) => (body += c.toString("utf8")));
    request.on("end", () => {
      seen.push({ method: request.method ?? "", path: request.url ?? "", authorization: request.headers.authorization, body, session: request.headers["x-formica-session"] as string | undefined });
      const a = answer(request.url ?? "", body);
      response.writeHead(a.status, { "content-type": "application/json" }).end(JSON.stringify(a.body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: url(server), seen };
}

const accounts: Record<string, string> = { "builder-sa": "system:serviceaccount:formica:formica-builder", "pm-sa": "system:serviceaccount:formica:formica-pm", "outer-sa": "system:serviceaccount:formica:formica-outer" };
const verifier = { verify: (token: string) => Promise.resolve(accounts[token] === undefined ? undefined : { username: accounts[token] }) };
const plainSecrets = (role: string) => ({ get: (name: string) => (name === "github-token" ? Promise.resolve(`${role}-token`) : Promise.reject(new Error(`no ${name}`))) });

const rules = (stop: Partial<FixedLayerRules["stop"]> = {}) => () => ({ stop: { all: false, inner: false, outer: false, meta: false, ...stop } }) as unknown as FixedLayerRules;

class FakeGrants implements ProxyGrants {
  readonly live: { role: string; repo: string; ref: string; sessionId: string }[] = [];
  list: ProxyRevocation[] = [];
  broken = false;
  allows(role: string, repo: string, ref: string, sessionId?: string) {
    if (this.broken) return Promise.reject(new Error("the database is down"));
    return Promise.resolve(this.live.some((g) => g.role === role && g.repo === repo && g.ref === ref && (sessionId === undefined || g.sessionId === sessionId)));
  }
  revocations() {
    return this.broken ? Promise.reject(new Error("the database is down")) : Promise.resolve(this.list);
  }
}

async function proxy(options: { grants?: ProxyGrants; rules?: () => FixedLayerRules; github?: Awaited<ReturnType<typeof upstream>>; secrets?: Parameters<typeof startCredentialProxy>[0]["secrets"]; now?: () => number } = {}) {
  const github = options.github ?? (await upstream());
  const git = await upstream();
  const slack = await upstream();
  const audit: AuditRecord[] = [];
  const server = await startCredentialProxy({
    upstreams: { github: github.url, git: git.url, slack: slack.url },
    secrets: options.secrets ?? plainSecrets,
    verifier,
    port: 0,
    audit: { append: (entry) => Promise.resolve(void audit.push(entry)) },
    policyVersion: () => "v1",
    revocationPollMs: 10,
    ...(options.grants === undefined ? {} : { grants: options.grants }),
    ...(options.rules === undefined ? {} : { rules: options.rules }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  servers.push(server);
  return { base: url(server), github, git, slack, audit };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

describe("the credential proxy's controls", () => {
  it("audits every forwarded write and refusal with the session the harness named, and does not pass the session on", async () => {
    const p = await proxy();
    const created = await fetch(`${p.base}/github/repos/acme/web/issues/3/comments`, { method: "POST", headers: { authorization: "Bearer pm-sa", "x-formica-session": "pm", "x-formica-issue": "3" }, body: JSON.stringify({ body: "hi" }) });
    expect(created.status).toBe(200);
    expect(p.github.seen[0]!.session).toBeUndefined();
    const refused = await fetch(`${p.base}/github/repos/acme/web/pulls/3/reviews`, { method: "POST", headers: { authorization: "Bearer pm-sa", "x-formica-session": "pm" }, body: "{}" });
    expect(refused.status).toBe(403);
    // 読み取りは記録しない。
    await fetch(`${p.base}/github/repos/acme/web/issues`, { headers: { authorization: "Bearer pm-sa", "x-formica-session": "pm" } });
    await settle();
    expect(p.audit.map((a) => [a.kind, a.sessionId, a.role, a.subject, a.policyVersion])).toEqual([
      ["proxy_write", "pm", "pm", "acme/web", "v1"],
      ["proxy_refusal", "pm", "pm", "acme/web", "v1"],
    ]);
    expect(p.audit[0]!.detail).toMatchObject({ method: "POST", path: "/repos/acme/web/issues/3/comments", status: 200, issue: 3 });
    expect(p.audit[1]!.detail).toMatchObject({ reason: "only judge reviews pull requests", status: 403 });
  });

  it("lets the builder push only to the branches it holds a live grant for, and refuses when the grants cannot be read", async () => {
    const grants = new FakeGrants();
    grants.live.push({ role: "builder", repo: "acme/web", ref: "refs/heads/formica/issue-7", sessionId: "builder" });
    const p = await proxy({ grants });
    const send = (ref: string, path = "/s/builder/git/acme/web.git/git-receive-pack") => fetch(`${p.base}${path}`, { method: "POST", headers: { authorization: basic("builder-sa") }, body: push(ref) });
    expect((await send("refs/heads/formica/issue-7")).status).toBe(200);
    expect((await send("refs/heads/formica/issue-8")).status).toBe(403);
    // 別の session の名で、ほかの session の許しを使うことはできない。
    expect((await send("refs/heads/formica/issue-7", "/s/builder-other/git/acme/web.git/git-receive-pack")).status).toBe(403);
    expect(p.git.seen).toHaveLength(1);
    grants.broken = true;
    expect((await send("refs/heads/formica/issue-7")).status).toBe(503);
    await settle();
    expect(p.audit.filter((a) => a.kind === "proxy_write")[0]!.detail).toMatchObject({ refs: [{ ref: "refs/heads/formica/issue-7", new: SHA }] });
    expect(p.audit.filter((a) => a.kind === "proxy_refusal").map((a) => a.detail?.reason)).toEqual([
      "builder holds no live grant to push refs/heads/formica/issue-8 in acme/web",
      "builder holds no live grant to push refs/heads/formica/issue-7 in acme/web",
      "the push grants cannot be read, so the push is refused",
    ]);
  });

  it("stops every write of a stopped loop but keeps reads, and shows the stop switch to the operator", async () => {
    let stop: Partial<FixedLayerRules["stop"]> = { inner: true };
    const p = await proxy({ rules: () => rules(stop)() });
    expect((await fetch(`${p.base}/github/repos/acme/web/issues/1/comments`, { method: "POST", headers: { authorization: "Bearer pm-sa" }, body: "{}" })).status).toBe(403);
    expect((await fetch(`${p.base}/github/repos/acme/web/issues`, { headers: { authorization: "Bearer pm-sa" } })).status).toBe(200);
    // Outer の改善役は inner の停止では止まらない。all では止まる。
    expect((await fetch(`${p.base}/github/repos/acme/formica/issues/1/comments`, { method: "POST", headers: { authorization: "Bearer outer-sa" }, body: "{}" })).status).toBe(200);
    stop = { all: true };
    expect((await fetch(`${p.base}/github/repos/acme/formica/issues/1/comments`, { method: "POST", headers: { authorization: "Bearer outer-sa" }, body: "{}" })).status).toBe(403);
    expect(await (await fetch(`${p.base}/fixed-layer/stop`)).json()).toMatchObject({ all: true });
    await settle();
    expect(p.audit.filter((a) => a.kind === "stop")).toHaveLength(2);
  });

  it("refuses revoked sessions and roles, drops their tokens, and refuses writes while the revocations cannot be read", async () => {
    const grants = new FakeGrants();
    const minted: string[] = [];
    const deleted: string[] = [];
    let counter = 0;
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const github = await upstream((path) => {
      if (path === "/app/installations/1/access_tokens") {
        const token = `ghs_${++counter}`;
        minted.push(token);
        return { status: 201, body: { token, expires_at: new Date(Date.now() + 3600_000).toISOString() } };
      }
      return { status: 200, body: {} };
    });
    const appSecrets = () => ({
      get: (name: string) => {
        const values: Record<string, string> = { "github-app-private-key": privateKey.export({ type: "pkcs8", format: "pem" }).toString(), "github-app-id": "9", "github-installation-id": "1" };
        return values[name] === undefined ? Promise.reject(new Error(`no ${name}`)) : Promise.resolve(values[name]);
      },
    });
    const p = await proxy({ grants, github, secrets: appSecrets });
    const write = (session: string) => fetch(`${p.base}/github/repos/acme/web/issues/1/comments`, { method: "POST", headers: { authorization: "Bearer pm-sa", "x-formica-session": session }, body: "{}" });
    expect((await write("pm")).status).toBe(200);
    // installation の token は、そのリポジトリにだけ届くよう絞って出す。
    const mint = p.github.seen.find((s) => s.path === "/app/installations/1/access_tokens")!;
    expect(JSON.parse(mint.body)).toEqual({ repositories: ["web"] });
    grants.list = [{ id: 1, kind: "session", subject: "pm", reason: "respond" }];
    await settle();
    expect((await write("pm")).status).toBe(403);
    // 取り消すと、手元の token を捨て、GitHub の側でも失効させる。
    for (const s of p.github.seen) if (s.method === "DELETE" && s.path === "/installation/token") deleted.push(s.authorization ?? "");
    expect(deleted).toEqual([`Bearer ${minted[0]}`]);
    // 取り消されていない session は、新しい token で続ける。
    expect((await write("pm-other")).status).toBe(200);
    expect(minted).toHaveLength(2);
    grants.list = [{ id: 2, kind: "role", subject: "pm", reason: "compromised" }];
    await settle();
    expect((await fetch(`${p.base}/github/repos/acme/web/issues`, { headers: { authorization: "Bearer pm-sa" } })).status).toBe(403);
  });

  it("refuses writes once the revocations have not been read for too long", async () => {
    const grants = new FakeGrants();
    let at = 0;
    const p = await proxy({ grants, now: () => at });
    grants.broken = true;
    at = 60_000;
    expect((await fetch(`${p.base}/github/repos/acme/web/issues/1/comments`, { method: "POST", headers: { authorization: "Bearer pm-sa" }, body: "{}" })).status).toBe(503);
    expect((await fetch(`${p.base}/github/repos/acme/web/issues`, { headers: { authorization: "Bearer pm-sa" } })).status).toBe(200);
    grants.broken = false;
    expect((await fetch(`${p.base}/github/repos/acme/web/issues/1/comments`, { method: "POST", headers: { authorization: "Bearer pm-sa" }, body: "{}" })).status).toBe(200);
  });

  it("refuses auto-merge on a quarantined pull request and on one it cannot read", async () => {
    const labels: Record<string, string[]> = { PR_ok: [], PR_bad: ["formica:quarantined"] };
    const github = await upstream((path, body) => {
      if (path === "/graphql" && body.includes("node(id")) {
        const id = (JSON.parse(body) as { variables: { id: string } }).variables.id;
        return labels[id] === undefined ? { status: 200, body: { data: { node: null } } } : { status: 200, body: { data: { node: { repository: { nameWithOwner: "acme/web" }, labels: { nodes: labels[id].map((name) => ({ name })) } } } } };
      }
      return { status: 200, body: { data: {} } };
    });
    const p = await proxy({ github });
    const merge = (id: string) =>
      fetch(`${p.base}/github/graphql`, { method: "POST", headers: { authorization: "Bearer builder-sa" }, body: JSON.stringify({ query: "mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { pullRequest { number } } }", variables: { id } }) });
    expect((await merge("PR_ok")).status).toBe(200);
    expect((await merge("PR_bad")).status).toBe(403);
    expect((await merge("PR_missing")).status).toBe(403);
    // GraphQL の読み取りは止めない。
    expect((await fetch(`${p.base}/github/graphql`, { method: "POST", headers: { authorization: "Bearer builder-sa" }, body: JSON.stringify({ query: "query { viewer { login } }" }) })).status).toBe(200);
    // どの役割も隔離の印を外せない。
    expect((await fetch(`${p.base}/github/repos/acme/web/issues/3/labels/formica%3Aquarantined`, { method: "DELETE", headers: { authorization: "Bearer builder-sa" } })).status).toBe(403);
  });

  it("refuses a write that names no repository", async () => {
    const p = await proxy();
    expect((await fetch(`${p.base}/github/user/repos`, { method: "POST", headers: { authorization: "Bearer pm-sa" }, body: "{}" })).status).toBe(403);
  });
});
