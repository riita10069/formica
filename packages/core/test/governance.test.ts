import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

describe("the rules that keep the fixed layer for humans", () => {
  it("asks a human code owner to review the fixed-layer schema and the rules that protect it", () => {
    const owned = read(".github/CODEOWNERS")
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("#"))
      .map((line) => line.split(/\s+/));
    for (const path of ["/fixed-layer/schema/", "/.github/CODEOWNERS", "/.github/rulesets/"]) {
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
