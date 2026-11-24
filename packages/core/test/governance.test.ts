import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

describe("the rules that keep the fixed layer for humans", () => {
  it("asks a human code owner to review every path except the few Meta may merge, the same paths in CODEOWNERS and in Meta's Rego", () => {
    const owned = read(".github/CODEOWNERS")
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("#"))
      .map((line) => line.split(/\s+/));
    // 既定では、すべての path に人間の owner が付く。formica の GitHub App は owner に入れない。入れると Meta の改善役が自分で承認できる。
    expect(owned[0]).toEqual(["*", "@riita10069"]);
    for (const entry of owned) expect(entry.slice(1).some((owner) => owner.includes("[bot]") || owner.includes("formica")), entry[0]).toBe(false);
    // owner を外した path と、meta.rego が自動で merge させる path を一致させる。片方だけを広げると、どちらかの関門が抜ける。
    const rego = read("fixed-layer/examples/adoption/meta.rego");
    const automatic = [...(/automatic := \[([^\]]*)\]/.exec(rego)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => `/${m[1]}`);
    expect(automatic.length).toBeGreaterThan(0);
    expect(owned.slice(1).map(([p, ...owners]) => [p, owners.length])).toEqual(automatic.map((p) => [p, 0]));
    // 自動で merge できるのはファイルだけで、ディレクトリごとは許さない。新しいファイルは人間が決める。
    for (const path of automatic) expect(path.endsWith("/"), path).toBe(false);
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
