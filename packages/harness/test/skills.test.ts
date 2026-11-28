import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAgentConfig } from "../src/config.ts";
import { configExtension, HARNESS_SETTINGS, harnessSettings } from "../src/roles/common.ts";
import { DEFAULT_SKILLS, loadSkills, skillBody } from "../src/skills.ts";

describe("Agent の YAML で宣言する skill", () => {
  it("書かなければ役割の既定を使い、コードを書く builder と meta には karpathy-guidelines が入る", () => {
    expect(DEFAULT_SKILLS.builder).toEqual(["karpathy-guidelines"]);
    const builder = loadSkills("builder", undefined);
    expect(builder.map((s) => s.name)).toEqual(["karpathy-guidelines"]);
    expect(builder[0]!.text).toContain("Surgical Changes");
    // front matter は system prompt に入れない。
    expect(builder[0]!.text.startsWith("---")).toBe(false);
    expect(loadSkills("meta", undefined).map((s) => s.name)).toEqual(["karpathy-guidelines"]);
    expect(loadSkills("judge", undefined)).toEqual([]);
  });

  it("空の list を書けば外れ、ほかの役割にも名前を書くだけで付けられる", () => {
    expect(loadSkills("builder", [])).toEqual([]);
    expect(loadSkills("planner", [{ name: "karpathy-guidelines" }]).map((s) => s.name)).toEqual(["karpathy-guidelines"]);
  });

  it("ConfigMap から mount した skill も読み、無い skill や重なる名前では起動しない", () => {
    const dir = mkdtempSync(join(tmpdir(), "skills-"));
    mkdirSync(join(dir, "house-style"));
    writeFileSync(join(dir, "house-style", "SKILL.md"), "---\nname: house-style\n---\n\nUse tabs.\n");
    expect(loadSkills("builder", [{ name: "house-style", path: join(dir, "house-style", "SKILL.md") }])).toEqual([{ name: "house-style", text: "Use tabs." }]);
    expect(() => loadSkills("builder", [{ name: "missing-skill" }])).toThrow(/is not at/);
    expect(() => loadSkills("builder", [{ name: "karpathy-guidelines" }, { name: "karpathy-guidelines" }])).toThrow(/twice/);
    expect(() => loadSkills("builder", [{ name: "../etc" }])).toThrow(/lower-case/);
  });

  it("front matter の無い SKILL.md はそのまま使う", () => {
    expect(skillBody("# Title\n\nBody\n")).toBe("# Title\n\nBody");
  });
});

describe("Agent の YAML で上書きする Harness の設定", () => {
  it("書かなければ formica の既定をそのまま使い、書いたものだけを重ねる", () => {
    expect(harnessSettings(undefined)).toBe(HARNESS_SETTINGS);
    // 既定では provider の prompt cache を 1 時間残す。既定の 5 分では、見回りの間に切れて会話の頭から毎回読み直す。
    expect(HARNESS_SETTINGS.stream.cacheRetention).toBe("long");
    expect((harnessSettings({ retries: 5 }) as typeof HARNESS_SETTINGS).stream.cacheRetention).toBe("long");
    const tuned = harnessSettings({ retries: 5, cacheRetention: "short" }) as typeof HARNESS_SETTINGS;
    expect(tuned.retry.maxRetries).toBe(5);
    expect(tuned.stream.cacheRetention).toBe("short");
    expect(tuned.compaction).toEqual(HARNESS_SETTINGS.compaction);
  });

  it("agent.json の skill と turn の上限と Harness の設定を読み、外れた値では起動しない", () => {
    const base = { role: "builder", model: { provider: "amazon-bedrock", modelId: "m" } };
    expect(parseAgentConfig(JSON.stringify({ ...base, skills: [{ name: "karpathy-guidelines" }], maxTurns: 80, harness: { retries: 2 } }))).toMatchObject({ maxTurns: 80, harness: { retries: 2 } });
    expect(() => parseAgentConfig(JSON.stringify({ ...base, maxTurns: 0 }))).toThrow(/maxTurns/);
    expect(() => parseAgentConfig(JSON.stringify({ ...base, harness: { cacheRetention: "forever" } }))).toThrow(/cacheRetention/);
    expect(() => parseAgentConfig(JSON.stringify({ ...base, harness: { compactionReserveTokens: 10 } }))).toThrow(/compactionReserveTokens/);
  });
});

describe("宣言した skill と Outer Loop の設定の版の skill", () => {
  it("宣言した skill を役割の指示のあとに置き、同じ名前を設定の版が持てば設定の版のほうだけを置く", () => {
    const declared = [{ name: "karpathy-guidelines", text: "declared" }, { name: "house-style", text: "tabs" }];
    const keys = (skills: { name: string; text: string }[]) => (configExtension({ instructions: "build", skills, tools: {} }, declared).sections ?? []).map((s) => s.key);
    expect(keys([])).toEqual(["role", "skill-karpathy-guidelines", "skill-house-style"]);
    expect(keys([{ name: "karpathy-guidelines", text: "tuned by the Outer Loop" }])).toEqual(["role", "skill-house-style", "skill-karpathy-guidelines"]);
  });
});
