import type { GitHubClient } from "@formica/connectors";

/**
 * commit の CI の結果を、決めた App の check suite すべてから決める。一つでも終わっていなければ pending、どれかが
 * success、skipped、neutral のほかで終われば failure。success になるのは、少なくとも一つが success で終わったときだけ。
 * 全部が skipped か neutral なら、何も確かめていないので failure にする。条件で飛ばされた job を通ったと数えないため。
 * 決めた App の suite が一つも無ければ pending。
 */
export async function ciConclusion(
  github: Pick<GitHubClient, "checkSuites">,
  repo: string,
  sha: string,
  apps: readonly string[],
): Promise<"success" | "failure" | "cancelled" | "pending"> {
  const suites = (await github.checkSuites(repo, sha)).check_suites.filter((s) => s.app !== null && apps.includes(s.app.slug));
  if (suites.length === 0 || suites.some((s) => s.status !== "completed")) return "pending";
  if (suites.some((s) => s.conclusion === "cancelled")) return "cancelled";
  const passed = suites.every((s) => s.conclusion === "success" || s.conclusion === "skipped" || s.conclusion === "neutral");
  return passed && suites.some((s) => s.conclusion === "success") ? "success" : "failure";
}
