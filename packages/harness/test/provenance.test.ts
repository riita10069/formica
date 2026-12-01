import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { parseRigManifest } from "@formica/core";
import { LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { afterEach, describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { sh } from "../src/checks.ts";
import { mergeEvidence } from "../src/evidence.ts";
import { requestIssue } from "../src/extensions/ralph.ts";
import { fixedLayerHash, provenanceTrailers, renderProvenance, scanLockfiles, trailerArgs, type Provenance } from "../src/provenance.ts";
import { builderProvenance, renderEvidence, renderPullRequestBody } from "../src/roles/builder.ts";

const routers: SandboxRouter[] = [];
afterEach(async () => {
  for (const r of routers.splice(0)) await r.close(context);
});

async function sandbox() {
  const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
  routers.push(router);
  return (await router.heavy(`provenance-${Math.random().toString(36).slice(2)}`)).env;
}

const digest = `sha256:${"a".repeat(64)}`;
const provenance: Provenance = {
  role: "builder",
  session: "builder-acme-shop-4-t1",
  issue: "acme/shop#4",
  model: "amazon-bedrock/global.anthropic.claude-opus-5-5",
  fixedLayer: { version: "2026-11-24", sha256: "b".repeat(64) },
  image: `000000000000.dkr.ecr.ap-northeast-1.amazonaws.com/formica/sandbox:abc@${digest}`,
};

describe("the provenance of the builder's commits", () => {
  it("writes one trailer per known field, and leaves out what is not known", () => {
    expect(provenanceTrailers(provenance)).toEqual([
      "Formica-Role: builder",
      "Formica-Session: builder-acme-shop-4-t1",
      "Formica-Issue: acme/shop#4",
      "Formica-Model: amazon-bedrock/global.anthropic.claude-opus-5-5",
      `Formica-Fixed-Layer: 2026-11-24 sha256:${"b".repeat(64)}`,
      `Formica-Image: 000000000000.dkr.ecr.ap-northeast-1.amazonaws.com/formica/sandbox:abc@${digest}`,
    ]);
    expect(provenanceTrailers({ role: "builder", session: "s" })).toEqual(["Formica-Role: builder", "Formica-Session: s"]);
  });

  it("strips quotes and newlines from values, so a trailer cannot break the sandbox's shell or add another trailer", () => {
    const args = trailerArgs({ role: "builder", session: "s'; rm -rf / #\nFormica-Role: judge" });
    expect(args).not.toContain("\n");
    expect(args.match(/'/g)).toHaveLength(4);
    expect(args).toContain("--trailer 'Formica-Session: s rm -rf / #Formica-Role: judge'");
  });

  it("names the Issue the work request points at, only when it is well formed", () => {
    expect(requestIssue({ repo: "acme/shop", issue: 4 })).toBe("acme/shop#4");
    expect(requestIssue({ repo: "acme/shop" })).toBeUndefined();
    expect(requestIssue({ repo: "acme shop", issue: 4 })).toBeUndefined();
    expect(requestIssue({ repo: "acme/shop", issue: 0 })).toBeUndefined();
  });

  it("hashes the fixed layer's rules together with the trust policy, and takes the sandbox image of the rig's pool", () => {
    expect(fixedLayerHash(exampleRules, "permit;")).not.toBe(fixedLayerHash(exampleRules, "forbid;"));
    expect(fixedLayerHash(exampleRules)).toBe(fixedLayerHash(JSON.parse(JSON.stringify(exampleRules)) as typeof exampleRules));
    const deps = { model: { provider: "amazon-bedrock", modelId: "m" }, rules: () => exampleRules, policy: () => ({ policies: "permit;" }) as never, sandboxImages: { node: "acme/node:1", web: `acme/web@${digest}` } };
    expect(builderProvenance(deps, "builder-x", "web")).toEqual({ role: "builder", session: "builder-x", model: "amazon-bedrock/m", fixedLayer: { version: "test", sha256: fixedLayerHash(exampleRules, "permit;") }, image: `acme/web@${digest}` });
    expect(builderProvenance({ ...deps, sandboxImages: {} }, "builder-x", "web").image).toBeUndefined();
  });

  it("commits with the trailers in a real git, so git log reads them back", async () => {
    const env = await sandbox();
    const made = await sh(env, `git init -q && echo a > a.txt && git add -A && git -c user.name=f -c user.email=f@x commit -qm 'ralph: item' ${trailerArgs(provenance)} && git log -1 --format='%(trailers:key=Formica-Issue,valueonly)%(trailers:key=Formica-Role,valueonly)'`, context);
    expect(made.exitCode, made.output).toBe(0);
    expect(made.output.trim().split("\n")).toEqual(["acme/shop#4", "builder"]);
  });

  it("hashes the workspace's lockfiles and fails on a package the fixed layer denies", async () => {
    const env = await sandbox();
    const lock = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/event-stream": { version: "3.3.6" } } });
    const setup = await sh(env, `git init -q && printf '%s' '${lock}' > package-lock.json && mkdir -p api node_modules/x && printf 'flask==3.0.0\\n' > api/requirements.txt && printf '{}' > node_modules/x/package-lock.json && printf 'node_modules\\n' > .gitignore`, context);
    expect(setup.exitCode, setup.output).toBe(0);
    const rules = { ...exampleRules, denylist: { packages: ["event-stream@3.3.6"] } };
    const found = await scanLockfiles(env, context, rules);
    // ignore された node_modules の下の lockfile は数えない。
    expect(found.lockfiles.map((l) => l.path)).toEqual(["api/requirements.txt", "package-lock.json"]);
    expect(found.lockfiles.every((l) => /^[0-9a-f]{64}$/.test(l.sha256))).toBe(true);
    expect(found.denied).toEqual(["package-lock.json pins event-stream@3.3.6, which the fixed layer's denylist refuses"]);
    expect((await scanLockfiles(env, context, exampleRules)).denied).toEqual([]);
  });
});

describe("the provenance on the pull request", () => {
  const rig = parseRigManifest({ name: "shop", pool: "node", setup: [], checks: [{ name: "unit", command: "npm test" }], probes: [] });
  const lockfiles = [{ path: "package-lock.json", sha256: "c".repeat(64) }];

  it("shows the trailers and the lockfile hashes in the pull request body and the evidence comment", () => {
    const body = renderPullRequestBody({ number: 4, items: [{ title: "a", detail: "" }], index: 1, sha: "d".repeat(40), provenance, lockfiles }, rig);
    expect(body).toContain("## Provenance");
    expect(body).toContain("- Formica-Issue: `acme/shop#4`");
    expect(body).toContain(`- Lockfile \`package-lock.json\`: sha256 \`${"c".repeat(64)}\``);
    expect(renderPullRequestBody({ number: 4, items: [], index: 0 }, rig)).not.toContain("Provenance");
    const comment = renderEvidence({ web: "https://github.com/acme/shop", branch: "formica/evidence-issue-4", commit: "e".repeat(40), dir: "dddddddddddd", sha: "d".repeat(40), files: [], dropped: [], provenance, lockfiles });
    expect(comment).toContain("### Provenance");
    expect(comment).toContain(`- Formica-Image: \`000000000000.dkr.ecr.ap-northeast-1.amazonaws.com/formica/sandbox:abc@${digest}\``);
    expect(renderProvenance(undefined)).toEqual([]);
  });

  it("takes the provenance of the last item that has one when merging the evidence", () => {
    const older = { ...provenance, session: "older" };
    const merged = mergeEvidence([
      { sha: "1", files: [], dropped: [], provenance: older, lockfiles: [] },
      { sha: "2", files: [], dropped: [], provenance, lockfiles },
      { sha: "3", files: [], dropped: [] },
    ]);
    expect(merged.provenance).toEqual(provenance);
    expect(merged.lockfiles).toEqual(lockfiles);
  });
});
