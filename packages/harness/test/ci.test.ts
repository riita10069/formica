import { describe, expect, it } from "vitest";
import { ciConclusion } from "../src/ci.ts";

const suites = (...list: { slug: string; status?: string; conclusion: string | null }[]) => ({
  checkSuites: () => Promise.resolve({ check_suites: list.map((s) => ({ app: { slug: s.slug }, status: s.status ?? "completed", conclusion: s.conclusion })) }),
});

describe("ciConclusion", () => {
  it("passes only when a suite of the CI app actually succeeded", async () => {
    expect(await ciConclusion(suites({ slug: "github-actions", conclusion: "success" }, { slug: "github-actions", conclusion: "skipped" }) as never, "a/b", "s", ["github-actions"])).toBe("success");
    // 条件で飛ばされた job だけなら、何も確かめていない。
    expect(await ciConclusion(suites({ slug: "github-actions", conclusion: "skipped" }) as never, "a/b", "s", ["github-actions"])).toBe("failure");
    expect(await ciConclusion(suites({ slug: "github-actions", conclusion: "neutral" }) as never, "a/b", "s", ["github-actions"])).toBe("failure");
    expect(await ciConclusion(suites({ slug: "github-actions", conclusion: "failure" }, { slug: "github-actions", conclusion: "success" }) as never, "a/b", "s", ["github-actions"])).toBe("failure");
    expect(await ciConclusion(suites({ slug: "github-actions", status: "in_progress", conclusion: null }) as never, "a/b", "s", ["github-actions"])).toBe("pending");
    // 決めた App のほかの suite は数えない。
    expect(await ciConclusion(suites({ slug: "someone-else", conclusion: "success" }) as never, "a/b", "s", ["github-actions"])).toBe("pending");
  });
});
