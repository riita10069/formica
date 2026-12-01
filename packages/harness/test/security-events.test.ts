import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { EMITTED_BY, SECURITY_EVENT_KINDS, SECURITY_EVENTS, type AuditRecord, type FixedLayerRules, type SecurityComponent, type SessionInfo } from "@formica/core";
import { startCredentialProxy } from "../src/credential-proxy.ts";
import { respond } from "../src/respond.ts";
import { pushGrants } from "../src/roles/builder.ts";
import { toolDecisionAudit } from "../src/roles/common.ts";

const servers: Server[] = [];
afterEach(() => Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve())))));

const sink = () => {
  const rows: AuditRecord[] = [];
  return { rows, append: (entry: AuditRecord) => Promise.resolve(void rows.push(entry)) };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** 部品ごとに、その部品が書くはずの種類を実際に書かせて、書いた種類を返す。 */
const emitters: Record<SecurityComponent, () => Promise<readonly string[]>> = {
  guard: async () => {
    const audit = sink();
    const write = toolDecisionAudit({ audit }, "builder", "builder")!;
    write({ tool: "start_issue", allowed: true, reasons: [], errors: [] });
    write({ tool: "read_scenarios", allowed: false, reasons: ["no policy permits it"], errors: [] });
    await settle();
    expect(audit.rows.map((r) => r.detail?.allowed)).toEqual([true, false]);
    return audit.rows.map((r) => r.kind);
  },
  "credential-proxy": async () => {
    const audit = sink();
    const upstream = createServer((_request, response) => response.writeHead(200, { "content-type": "application/json" }).end("{}"));
    servers.push(upstream);
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const github = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    let stopped = false;
    const proxy = await startCredentialProxy({
      upstreams: { github },
      secrets: () => ({ get: (name: string) => (name === "github-token" ? Promise.resolve("token") : Promise.reject(new Error(name))) }),
      verifier: { verify: () => Promise.resolve({ username: "system:serviceaccount:formica:formica-pm" }) },
      port: 0,
      audit,
      rules: () => ({ stop: { all: stopped, inner: false, outer: false, meta: false } }) as unknown as FixedLayerRules,
    });
    servers.push(proxy);
    const base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/github`;
    const post = (path: string) => fetch(`${base}${path}`, { method: "POST", headers: { authorization: "Bearer pm" }, body: "{}" });
    await post("/repos/acme/web/issues/1/comments");
    await post("/repos/acme/web/pulls/1/reviews");
    stopped = true;
    await post("/repos/acme/web/issues/1/comments");
    await settle();
    return audit.rows.map((r) => r.kind);
  },
  builder: async () => {
    const audit = sink();
    const live: string[] = [];
    const grants = pushGrants({
      deps: {
        audit,
        grants: {
          grant: (input) => Promise.resolve(void live.push(...input.refPrefixes)),
          end: (input) => Promise.resolve(live.splice(live.indexOf(input.refPrefix!), 1).length),
        },
      },
      sessionId: "builder",
    });
    await grants.grant({ repo: "acme/web", branch: "formica/issue-7", number: 7 });
    expect(live).toEqual(["refs/heads/formica/issue-7", "refs/heads/formica/evidence-issue-7"]);
    await grants.end({ repo: "acme/web", branch: "formica/issue-7", number: 7 });
    expect(live).toEqual([]);
    await settle();
    return audit.rows.map((r) => r.kind);
  },
  respond: async () => {
    const audit = sink();
    const session: SessionInfo = { sessionId: "pm", role: "pm", status: "open" };
    await respond("pm", {
      sessions: { get: () => Promise.resolve(session), ownedBySession: () => Promise.resolve([]), close: () => Promise.resolve() },
      grants: { revoke: () => Promise.resolve(), ofSession: () => Promise.resolve([]) },
      audit: { ...audit, ofSession: () => Promise.resolve([]) },
    });
    return audit.rows.map((r) => r.kind);
  },
};

describe("the security event catalog", () => {
  it("names a component for every kind, and every component emits each kind it is listed for", async () => {
    for (const kind of SECURITY_EVENT_KINDS) {
      const owners = Object.entries(EMITTED_BY).filter(([, kinds]) => kinds.includes(kind)).map(([component]) => component);
      expect(owners, kind).toContain(SECURITY_EVENTS[kind].component);
    }
    for (const [component, kinds] of Object.entries(EMITTED_BY) as [SecurityComponent, readonly string[]][]) {
      const emitted = new Set(await emitters[component]());
      for (const kind of kinds) expect(emitted.has(kind), `${component} emits ${kind}`).toBe(true);
      // 一覧に無い種類は書かない。
      for (const kind of emitted) expect(SECURITY_EVENT_KINDS as readonly string[], `${component} wrote ${kind}`).toContain(kind);
    }
  });
});
