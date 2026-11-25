import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { parseFixedLayerRules, parseRigManifest } from "../src/index.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../../fixed-layer/", import.meta.url));

describe("fixed layer schema", () => {
  it("validates the example rules and exports exactly the committed JSON that harness reads", async () => {
    const { stdout } = await run("cue", ["export", "-e", "rules", `${root}schema/rules.cue`, `${root}examples/rules.cue`]);
    const committed = readFileSync(`${root}examples/rules.json`, "utf8");
    expect(JSON.parse(stdout)).toEqual(JSON.parse(committed));
    const rules = parseFixedLayerRules(committed);
    expect(rules.stop).toEqual({ all: false, inner: false, outer: false, meta: false });
  });

  it("rejects people without an identity, thresholds over 1 and unknown candidate kinds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cue-"));
    const base = readFileSync(`${root}examples/rules.cue`, "utf8");
    const cases = [
      base.replace('{name: "alice", github: "alice", slack: "U0ALICE"}', '{name: "alice"}'),
      base.replace("threshold: 0.9", "threshold: 1.5"),
      base.replace('system: ["fix", "investigation"]', 'system: ["merge-everything"]'),
    ];
    for (const [i, text] of cases.entries()) {
      const file = join(dir, `bad${i}.cue`);
      writeFileSync(file, text);
      await expect(run("cue", ["vet", "-c", `${root}schema/rules.cue`, file])).rejects.toThrow();
    }
  });

  it("validates every example rig against the rig schema", async () => {
    for (const name of readdirSync(`${root}examples/rigs`)) {
      await run("cue", ["vet", "-c", "-d", "#Rig", `${root}schema/rig.cue`, `${root}examples/rigs/${name}`]);
      expect(parseRigManifest(JSON.parse(readFileSync(`${root}examples/rigs/${name}`, "utf8"))).checks.length).toBeGreaterThan(0);
    }
    const dir = mkdtempSync(join(tmpdir(), "rig-"));
    // judge の probe が外のサービスを叩けないよう、http の probe は sandbox の中の localhost だけを指す。
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ name: "x", pool: "node", setup: [], checks: [{ name: "t", command: "true" }], probes: [{ name: "p", kind: "http", baseUrl: "https://example.com" }] }));
    await expect(run("cue", ["vet", "-c", "-d", "#Rig", `${root}schema/rig.cue`, join(dir, "bad.json")])).rejects.toThrow();
    // 動作確認の手順は、rig にある probe だけを名指せる。
    expect(() => parseRigManifest({ name: "x", pool: "node", setup: [], checks: [{ name: "t", command: "true" }], probes: [], playbook: [{ name: "s", probe: "missing", expect: {} }] })).toThrow(/unknown probe/);
  });
});
