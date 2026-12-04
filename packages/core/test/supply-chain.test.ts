import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { deniedImage, deniedMcpServer, deniedPackages, deniedSkill, imageDigest, isLockfile, lockedPackages, parseFixedLayerRules } from "../src/index.ts";
import { exampleRules } from "./rules.ts";

const digest = `sha256:${"a".repeat(64)}`;
const base = JSON.parse(readFileSync(fileURLToPath(new URL("../../../fixed-layer/examples/rules.json", import.meta.url)), "utf8")) as Record<string, unknown>;

describe("the fixed layer's denylist", () => {
  it("reads the example's denied packages and refuses a malformed entry instead of treating it as empty", () => {
    expect(parseFixedLayerRules(JSON.stringify(base)).denylist?.packages).toContain("event-stream@3.3.6");
    expect(() => parseFixedLayerRules(JSON.stringify({ ...base, denylist: { images: ["node:24"] } }))).toThrow(/denylist.images/);
    expect(() => parseFixedLayerRules(JSON.stringify({ ...base, denylist: { skills: "x" } }))).toThrow(/must be a list/);
    expect(() => parseFixedLayerRules(JSON.stringify({ ...base, denylist: { packages: ["left-pad"] } }))).toThrow(/denylist.packages/);
  });

  it("refuses a denied image by digest, and a tag-only reference whenever any digest is denied", () => {
    const rules = { ...exampleRules, denylist: { images: [digest] } };
    expect(imageDigest(`ghcr.io/a/b:1@${digest}`)).toBe(digest);
    expect(deniedImage(rules, `ghcr.io/a/b:1@${digest}`)).toMatch(/denylist/);
    expect(deniedImage(rules, `ghcr.io/a/b@sha256:${"b".repeat(64)}`)).toBeUndefined();
    expect(deniedImage(rules, "ghcr.io/a/b:1")).toMatch(/no digest/);
    expect(deniedImage(exampleRules, "ghcr.io/a/b:1")).toBeUndefined();
  });

  it("names denied skills by content hash and MCP servers by name", () => {
    const rules = { ...exampleRules, denylist: { skills: ["c".repeat(64)], mcpServers: ["sentry"] } };
    expect(deniedSkill(rules, "c".repeat(64))).toBe(true);
    expect(deniedSkill(rules, "d".repeat(64))).toBe(false);
    expect(deniedMcpServer(rules, "sentry")).toBe(true);
    expect(deniedMcpServer(exampleRules, "sentry")).toBe(false);
  });
});

describe("lockfile scanning", () => {
  it("knows which files are lockfiles", () => {
    for (const path of ["package-lock.json", "web/pnpm-lock.yaml", "go.sum", "requirements.txt", "api/requirements-dev.txt"]) expect(isLockfile(path), path).toBe(true);
    for (const path of ["package.json", "go.mod", "requirements/base.in", "notes.txt"]) expect(isLockfile(path), path).toBe(false);
  });

  it("reads name@version from npm's lockfile versions 1 to 3", () => {
    const v3 = JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "app" }, "node_modules/event-stream": { version: "3.3.6" }, "node_modules/a/node_modules/@scope/b": { version: "1.0.0" } } });
    expect(lockedPackages("package-lock.json", v3).sort()).toEqual(["@scope/b@1.0.0", "event-stream@3.3.6"]);
    const v1 = JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: "1.0.0", dependencies: { "flatmap-stream": { version: "0.1.1" } } } } });
    expect(lockedPackages("package-lock.json", v1).sort()).toEqual(["a@1.0.0", "flatmap-stream@0.1.1"]);
    expect(lockedPackages("package-lock.json", "not json")).toEqual([]);
  });

  it("reads name@version from pnpm's lockfile v6 and v9, including scoped names and peer suffixes", () => {
    const v9 = ["lockfileVersion: '9.0'", "packages:", "  event-stream@3.3.6:", "    resolution: {integrity: x}", "  '@scope/b@1.0.0':", "    resolution: {integrity: y}", "snapshots:", "  c@2.0.0(react@18.0.0):", "    dependencies:"].join("\n");
    expect(lockedPackages("pnpm-lock.yaml", v9)).toEqual(expect.arrayContaining(["event-stream@3.3.6", "@scope/b@1.0.0", "c@2.0.0"]));
    const v6 = ["lockfileVersion: '6.0'", "packages:", "  /event-stream@3.3.6:", "    resolution: {integrity: x}", "  /@scope/b/1.0.0:", "    dev: false"].join("\n");
    expect(lockedPackages("pnpm-lock.yaml", v6)).toEqual(expect.arrayContaining(["event-stream@3.3.6", "@scope/b@1.0.0"]));
  });

  it("reads module@version from go.sum and name@version from pinned requirements", () => {
    expect(lockedPackages("go.sum", "github.com/a/b v1.2.3 h1:abc=\ngithub.com/a/b v1.2.3/go.mod h1:def=\n")).toEqual(["github.com/a/b@v1.2.3"]);
    expect(lockedPackages("requirements.txt", "Requests==2.31.0 \\\n    --hash=sha256:x\nctx[extra]===0.1.2 ; python_version > '3'\n# comment\nflask>=2\n").sort()).toEqual(["ctx@0.1.2", "requests@2.31.0"]);
  });

  it("matches the denylist exactly, normalising only Python names", () => {
    const lock = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/event-stream": { version: "3.3.6" }, "node_modules/ua-parser-js": { version: "0.7.30" } } });
    expect(deniedPackages(["event-stream@3.3.6", "ua-parser-js@0.7.29"], "package-lock.json", lock)).toEqual(["event-stream@3.3.6"]);
    expect(deniedPackages(["Py_Thing@1.0"], "requirements.txt", "py-thing==1.0\n")).toEqual(["py-thing@1.0"]);
    expect(deniedPackages([], "package-lock.json", lock)).toEqual([]);
  });
});
