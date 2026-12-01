import { describe, expect, it } from "vitest";
import { matchesGlob, parseRigManifest, touchedRig, unlistedPlaybookFiles } from "../src/rig.ts";

describe("unlistedPlaybookFiles", () => {
  it("names the playbook files a command runs that the rig does not put into the sandbox", () => {
    const rig = parseRigManifest({
      name: "shop",
      pool: "node",
      setup: [],
      checks: [],
      files: ["e2e/token.mjs", "data/decks/a.tgz.b64"],
      launch: { command: 'sh "$FORMICA_PLAYBOOK/data/unpack.sh" && make run' },
      probes: [
        { name: "cli", kind: "exec", command: 'node "$FORMICA_PLAYBOOK/e2e/token.mjs" {*}' },
        { name: "publish", kind: "exec", command: 'node "${FORMICA_PLAYBOOK}/e2e/publish.mjs" {*}' },
        { name: "decks", kind: "exec", command: 'ls "$FORMICA_PLAYBOOK/data/decks/"' },
      ],
    });
    expect(unlistedPlaybookFiles(rig)).toEqual(["data/unpack.sh", "e2e/publish.mjs"]);
  });
});

describe("touchedRig", () => {
  it("keeps only the playbook steps and charters whose touches match a changed file, and always keeps those without touches", () => {
    expect([matchesGlob("ui/src/App.vue", "ui/**"), matchesGlob("ui/App.vue", "ui/*"), matchesGlob("ui/src/App.vue", "ui/*"), matchesGlob("a/b/c.go", "**/*.go"), matchesGlob("c.go", "**/*.go")]).toEqual([true, true, false, true, true]);
    const rig = parseRigManifest({
      name: "shop",
      pool: "node",
      setup: [],
      checks: [{ name: "unit", command: "make test" }],
      probes: [{ name: "web", kind: "browser", baseUrl: "http://127.0.0.1:3000" }],
      playbook: [
        { name: "health", probe: "web", expect: {} },
        { name: "home", probe: "web", touches: ["ui/**"], expect: {} },
      ],
      explore: [
        { name: "design", goal: "looks right", touches: ["ui/**"] },
        { name: "search", goal: "finds decks", touches: ["internal/search/**", "ui/src/search/**"] },
      ],
    });
    const server = touchedRig(rig, ["internal/search/index.go"]);
    expect([server.rig.playbook?.map((s) => s.name), server.rig.explore?.map((c) => c.name), server.rig.checks.length]).toEqual([["health"], ["search"], 1]);
    expect(server.skipped).toEqual(["playbook step home (touches none of the changed files: ui/**)", "charter design (touches none of the changed files: ui/**)"]);
    expect(touchedRig(rig, ["ui/src/App.vue"]).rig.explore?.map((c) => c.name)).toEqual(["design"]);
  });
});
