import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

describe("the rules that keep the fixed layer for humans", () => {
  it("asks a human code owner to review the fixed layer and every boundary that protects it, the same paths Meta may not merge", () => {
    const owned = read(".github/CODEOWNERS")
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("#"))
      .map((line) => line.split(/\s+/));
    // meta.rego が自動で merge させない範囲と、CODEOWNERS の範囲を一致させる。片方だけを広げると、どちらかの関門が抜ける。
    const rego = read("fixed-layer/examples/adoption/meta.rego");
    const protectedPaths = [...(/protected := \[([^\]]*)\]/.exec(rego)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => `/${m[1]}`);
    expect(protectedPaths.length).toBeGreaterThan(5);
    expect(owned.map(([p]) => p).sort()).toEqual([...protectedPaths].sort());
    for (const path of protectedPaths) {
      const entry = owned.find(([p]) => p === path);
      expect(entry, path).toBeDefined();
      // formica の GitHub App は owner に入れない。入れると Meta の改善役が自分で承認できてしまう。
      expect(entry!.slice(1).some((owner) => owner.includes("[bot]") || owner.includes("formica"))).toBe(false);
    }
  });

  it("requires code owner review on the default branch and lets nobody bypass it", () => {
    const ruleset = JSON.parse(read(".github/rulesets/main.json")) as {
      enforcement: string;
      bypass_actors: unknown[];
      rules: { type: string; parameters?: { require_code_owner_review?: boolean } }[];
    };
    expect(ruleset.enforcement).toBe("active");
    expect(ruleset.bypass_actors).toEqual([]);
    expect(ruleset.rules.find((r) => r.type === "pull_request")?.parameters?.require_code_owner_review).toBe(true);
  });
});
