import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error 素の JavaScript の道具で、型の宣言を持たない。
import { addPools, addSecretaryAccounts, disableRoles, dropSecretary, render, rolesToDisable, substitute, useRealGitHub, values } from "./render.mjs";
import { parseAllDocuments } from "yaml";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const outputs = JSON.parse(readFileSync(here("./terraform-output.example.json"), "utf8")) as Record<string, unknown>;
const instance = JSON.parse(readFileSync(here("../../deploy/instance.example.json"), "utf8")) as Record<string, unknown>;
type Table = Record<string, string>;
const table = (values as (o: unknown, i: unknown) => Table)(outputs, instance);

describe("render", () => {
  it("leaves out the Agent of an improvement loop the instance turns off, and refuses to turn off a role the Inner Loop needs", () => {
    const out = mkdtempSync(join(tmpdir(), "render-"));
    (render as (d: string, t: Table, o: string) => number)(here("../../deploy"), table, out);
    (disableRoles as (o: string, r: string[]) => string[])(out, ["meta"]);
    const agents = readFileSync(join(out, "agents/agents.yaml"), "utf8");
    expect(agents).not.toMatch(/^ {2}role: meta$/m);
    expect(agents).toMatch(/^ {2}role: outer$/m);
    expect(agents).toMatch(/^ {2}role: builder$/m);
    expect(readFileSync(join(out, "dispatcher/dispatcher.yaml"), "utf8")).toContain('FORMICA_DISPATCH_ROLES, value: "triage,pm,qa,planner,builder,judge,outer,secretary" }');
    expect(() => (disableRoles as (o: string, r: string[]) => string[])(out, ["judge"])).toThrow(/meta and outer/);
  });

  it("points the credential proxy at the real GitHub through the GitHub-only egress proxy when the instance asks for it, and leaves the mock otherwise", () => {
    const out = mkdtempSync(join(tmpdir(), "render-"));
    (render as (d: string, t: Table, o: string) => number)(here("../../deploy"), table, out);
    expect(readFileSync(join(out, "kustomization.yaml"), "utf8")).not.toContain("github-proxy");
    (useRealGitHub as (o: string, t: Table) => void)(out, table);
    const credentials = readFileSync(join(out, "credential-proxy/proxy.yaml"), "utf8");
    expect(credentials).not.toContain("mock-github");
    expect(credentials).toContain('FORMICA_GITHUB_URL, value: "https://api.github.com"');
    expect(credentials).toContain('FORMICA_GIT_URL, value: "https://github.com"');
    expect(credentials).toContain('HTTPS_PROXY, value: "http://formica-github-proxy.formica-github-proxy.svc:3128"');
    // AWS の API と cluster の中は egress の proxy を通さない。
    expect(credentials).toMatch(/NO_PROXY, value: "\.amazonaws\.com,.*\.svc,/);
    expect(credentials).toContain("name: formica-credentials-egress");
    // 役割の harness は、本物でも認証の proxy に名乗るだけ。
    expect(readFileSync(join(out, "agents/role-defaults.yaml"), "utf8")).not.toContain("api.github.com");
    expect(readFileSync(join(out, "kustomization.yaml"), "utf8")).toContain("  - github-proxy/proxy.yaml");
    const proxy = readFileSync(here("../../deploy/github-proxy/proxy.yaml"), "utf8");
    expect(proxy).toContain("acl github dstdomain api.github.com github.com uploads.github.com");
    expect(proxy).toContain("app.kubernetes.io/name: formica-credentials");
    expect(proxy).toContain("http_access deny all");
  });

  it("names every role's login after the one App the instance uses for all roles", () => {
    const out = mkdtempSync(join(tmpdir(), "render-"));
    (render as (d: string, t: Table, o: string) => number)(here("../../deploy"), table, out);
    (useRealGitHub as (o: string, t: Table, a: string) => void)(out, table, "formica");
    const defaults = readFileSync(join(out, "agents/role-defaults.yaml"), "utf8");
    expect(defaults).not.toMatch(/formica-(triage|pm|builder|judge)\[bot\]/);
    expect(defaults).toContain('FORMICA_GITHUB_LOGIN: "formica[bot]"');
    expect(defaults).toContain("builder=formica[bot],judge=formica[bot]");
    expect(() => (useRealGitHub as (o: string, t: Table, a: string) => void)(out, table, "Not A Slug")).toThrow(/slug/);
  });

  it("limits the App's installation token to the repositories the instance names", () => {
    const out = mkdtempSync(join(tmpdir(), "render-"));
    (render as (d: string, t: Table, o: string) => number)(here("../../deploy"), table, out);
    (useRealGitHub as (o: string, t: Table, a: string, r: string[]) => void)(out, table, "formica", ["slidev-spot", "formica"]);
    expect(readFileSync(join(out, "credential-proxy/proxy.yaml"), "utf8")).toContain('- { name: FORMICA_GITHUB_REPOSITORIES, value: "slidev-spot,formica" }');
    expect(() => (useRealGitHub as (o: string, t: Table, a: string, r: string[]) => void)(out, table, "formica", ["riita10069/slidev-spot"])).toThrow(/without the owner/);
  });

  it("fills every placeholder in deploy from the Terraform outputs and the instance settings", () => {
    const out = mkdtempSync(join(tmpdir(), "render-"));
    (render as (d: string, t: Table, o: string) => number)(here("../../deploy"), table, out);
    const agents = readFileSync(join(out, "agents/agents.yaml"), "utf8");
    expect(agents).not.toMatch(/\$\{[A-Z]/);
    const defaults = readFileSync(join(out, "agents/role-defaults.yaml"), "utf8");
    expect(defaults).not.toMatch(/\$\{[A-Z]/);
    expect(defaults).toContain("s3://formica-objects-000000000000");
    expect(agents).toContain("formica/fixed/evaluator:2026-11-24");
    expect(readFileSync(join(out, "jobs/evaluation.yaml"), "utf8")).toContain("'000000000000.dkr.ecr.ap-northeast-1.amazonaws.com/formica/fixed/evaluator:2026-11-24'");
  });

  it("refuses unknown placeholders and moving tags", () => {
    expect(() => (substitute as (t: string, v: Table, w: string) => string)("x: ${NOPE}", table, "x.yaml")).toThrow(/unknown or empty \$\{NOPE\}/);
    expect(() => (values as (o: unknown, i: unknown) => Table)(outputs, { ...instance, tags: { harness: "latest", sandbox: "a", operator: "a", evaluator: "a" } })).toThrow(/fixed tag/);
  });

  it("prefers digests, accepting tag@sha256 and a bare sha256 while still refusing a moving tag without a digest", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const pinned = (values as (o: unknown, i: unknown) => Table)(outputs, { ...instance, tags: { harness: `abc@${digest}`, sandbox: digest, operator: `latest@${digest}`, evaluator: "2026-11-24" } });
    expect(pinned.IMAGE_HARNESS).toMatch(new RegExp(`/harness:abc@${digest}$`));
    expect(pinned.IMAGE_SANDBOX).toMatch(new RegExp(`/sandbox@${digest}$`));
    // latest でも digest が中身を決めるので受ける。
    expect(pinned.IMAGE_OPERATOR).toMatch(new RegExp(`:latest@${digest}$`));
    expect(JSON.parse(pinned.SANDBOX_IMAGES!)).toEqual({ node: pinned.IMAGE_SANDBOX, web: "000000000000.dkr.ecr.ap-northeast-1.amazonaws.com/acme/web-sandbox:2026-11-25" });
    expect(() => (values as (o: unknown, i: unknown) => Table)(outputs, { ...instance, tags: { ...(instance.tags as Table), harness: "abc@sha256:short" } })).toThrow(/malformed digest/);
    expect(() => (values as (o: unknown, i: unknown) => Table)(outputs, { ...instance, tags: { ...(instance.tags as Table), harness: undefined } })).toThrow(/fixed tag or a digest/);
  });

  it("refuses an image on the fixed layer's denylist, and a tag-only image once anything is denied", () => {
    const digest = `sha256:${"b".repeat(64)}`;
    const rules = { denylist: { images: [digest] } };
    const tags = { harness: `1@sha256:${"c".repeat(64)}`, sandbox: `1@sha256:${"c".repeat(64)}`, operator: `1@sha256:${"c".repeat(64)}`, evaluator: `1@sha256:${"c".repeat(64)}` };
    const ok = { ...instance, tags, pools: {} };
    expect(() => (values as (o: unknown, i: unknown, r: unknown) => Table)(outputs, ok, rules)).not.toThrow();
    expect(() => (values as (o: unknown, i: unknown, r: unknown) => Table)(outputs, { ...ok, tags: { ...tags, sandbox: `1@${digest}` } }, rules)).toThrow(/denylist/);
    expect(() => (values as (o: unknown, i: unknown, r: unknown) => Table)(outputs, { ...ok, tags: { ...tags, sandbox: "1" } }, rules)).toThrow(/no digest/);
    const out = mkdtempSync(join(tmpdir(), "render-"));
    (render as (d: string, t: Table, o: string) => number)(here("../../deploy"), table, out);
    expect(() => (addPools as (o: string, p: unknown, r: unknown) => string[])(out, { web: `acme/web@${digest}` }, rules)).toThrow(/denylist/);
    // 例の固定層は images を断らないので、tag だけの例の instance もそのまま書き出せる。
    const example = JSON.parse(readFileSync(here("../../fixed-layer/examples/rules.json"), "utf8")) as unknown;
    expect(() => (values as (o: unknown, i: unknown, r: unknown) => Table)(outputs, instance, example)).not.toThrow();
  });

  it("adds the instance's product sandbox pools to every sandbox namespace, copying formica's template with only the image changed", () => {
    const out = mkdtempSync(join(tmpdir(), "render-"));
    (render as (d: string, t: Table, o: string) => number)(here("../../deploy"), table, out);
    const written = (addPools as (o: string, p: unknown) => string[])(out, { web: "000000000000.dkr.ecr.ap-northeast-1.amazonaws.com/acme/web-sandbox:2026-11-25" });
    expect(written).toHaveLength(5);
    const pools = readFileSync(join(out, "judge-sandbox/pools.yaml"), "utf8");
    expect(pools).toContain("name: web-toolchain");
    expect(pools).toMatch(/kind: SandboxWarmPool\nmetadata:\n {2}name: web\n/);
    expect(pools).toContain("image: 000000000000.dkr.ecr.ap-northeast-1.amazonaws.com/acme/web-sandbox:2026-11-25");
    // 隔離と権限の設定は formica の雛形のまま。
    expect(pools).toContain("runtimeClassName: isolated-sandbox");
    expect(pools).toContain("automountServiceAccountToken: false");
    expect(readFileSync(join(out, "kustomization.yaml"), "utf8")).toContain("  - judge-sandbox/pools.yaml");
    // sandbox の claim の admission も、足した pool から取ることを許す。
    // 許すのは formica の node と instance の pools の名前だけで、ほかの名前の雛形からは取らせない。
    const admission = readFileSync(join(out, "sandbox/admission.yaml"), "utf8");
    expect(admission).toContain(`expression: "['node', 'web']"`);
    expect(admission).toContain("object.spec.warmPoolRef.name in variables.pools");
    expect(admission.match(/expression: "\[[^\]]*\]"/g)).toEqual([`expression: "['node', 'web']"`]);
    expect(() => (addPools as (o: string, p: unknown) => string[])(out, { web: "acme/web:latest" })).toThrow(/fixed tag/);
    expect(() => (addPools as (o: string, p: unknown) => string[])(out, { node: "acme/web:1" })).toThrow(/other than node/);
  });

  it("lets only the person's own group make their secretary token and reach the secretary's Pod", () => {
    const out = mkdtempSync(join(tmpdir(), "render-"));
    (render as (d: string, t: Table, o: string) => number)(here("../../deploy"), table, out);
    (addSecretaryAccounts as (o: string, p: string[]) => string[])(out, ["Alice-X", "bob"]);
    const docs = parseAllDocuments(readFileSync(join(out, "secretary/people.yaml"), "utf8")).map((d) => d.toJS() as { kind: string; metadata: { name: string; namespace: string }; rules?: { apiGroups: string[]; resources: string[]; resourceNames?: string[]; verbs: string[] }[]; roleRef?: { kind: string; name: string }; subjects?: { kind: string; name: string }[] });
    expect(docs.map((d) => `${d.kind}/${d.metadata.name}`)).toEqual([
      "ServiceAccount/formica-secretary-alice-x",
      "Role/formica-secretary-alice-x",
      "RoleBinding/formica-secretary-alice-x",
      "ServiceAccount/formica-secretary-bob",
      "Role/formica-secretary-bob",
      "RoleBinding/formica-secretary-bob",
    ]);
    const role = docs.find((d) => d.kind === "Role" && d.metadata.name === "formica-secretary-alice-x")!;
    expect(role.metadata.namespace).toBe("formica");
    // token はその人の ServiceAccount のものだけ。Deployment も secretary のものだけを読める。
    expect(role.rules).toContainEqual({ apiGroups: [""], resources: ["serviceaccounts/token"], resourceNames: ["formica-secretary-alice-x"], verbs: ["create"] });
    expect(role.rules).toContainEqual({ apiGroups: ["apps"], resources: ["deployments"], resourceNames: ["formica-secretary"], verbs: ["get"] });
    expect(role.rules).toContainEqual({ apiGroups: [""], resources: ["pods/portforward"], verbs: ["create"] });
    for (const rule of role.rules!) {
      expect(rule.verbs.every((v) => ["get", "list", "create"].includes(v)), JSON.stringify(rule)).toBe(true);
      if (rule.resources.includes("serviceaccounts/token")) expect(rule.resourceNames).toEqual(["formica-secretary-alice-x"]);
      expect(rule.resources).not.toContain("serviceaccounts");
      expect(rule.resources).not.toContain("secrets");
    }
    const binding = docs.find((d) => d.kind === "RoleBinding" && d.metadata.name === "formica-secretary-alice-x")!;
    expect(binding.roleRef).toMatchObject({ kind: "Role", name: "formica-secretary-alice-x" });
    expect(binding.subjects).toEqual([{ apiGroup: "rbac.authorization.k8s.io", kind: "Group", name: "formica-secretary:alice-x" }]);
    expect(readFileSync(join(out, "kustomization.yaml"), "utf8")).toContain("  - secretary/people.yaml\n");
    expect(() => (addSecretaryAccounts as (o: string, p: string[]) => string[])(out, ["alice", "Alice"])).toThrow(/twice/);
  });

  it("leaves the secretary out when the instance names nobody to talk to it", () => {
    const toDisable = rolesToDisable as (i: unknown) => string[];
    expect(toDisable({})).toEqual(["secretary"]);
    expect(toDisable({ secretaryPeople: [], disabledRoles: ["meta"] })).toEqual(["meta", "secretary"]);
    expect(toDisable({ secretaryPeople: ["alice"] })).toEqual([]);
    expect(toDisable({ secretaryPeople: ["alice"], disabledRoles: ["secretary"] })).toEqual(["secretary"]);
    const out = mkdtempSync(join(tmpdir(), "render-"));
    (render as (d: string, t: Table, o: string) => number)(here("../../deploy"), table, out);
    (disableRoles as (o: string, r: string[]) => string[])(out, toDisable({}));
    (dropSecretary as (o: string) => void)(out);
    expect(readFileSync(join(out, "agents/agents.yaml"), "utf8")).not.toMatch(/^ {2}role: secretary$/m);
    expect(readFileSync(join(out, "dispatcher/dispatcher.yaml"), "utf8")).toContain('FORMICA_DISPATCH_ROLES, value: "triage,pm,qa,planner,builder,judge,outer,meta" }');
    expect(readFileSync(join(out, "kustomization.yaml"), "utf8")).not.toContain("secretary/");
  });
});
