import { quote } from "@formica/policy";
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

/** read_ci が返す、commit の CI の結果。judge は PR の head を、triage は既定のブランチの落ちた commit を読む。job の log は終わりの行だけを、引用として返す。 */
export async function ciReport(
  github: Pick<GitHubClient, "checkRuns" | "workflowRuns" | "runArtifacts" | "jobLog">,
  repo: string,
  sha: string,
): Promise<string> {
  const lines: string[] = [];
  const runs = (await github.checkRuns(repo, sha)).check_runs;
  if (runs.length === 0) lines.push(`No check runs on ${sha.slice(0, 12)} yet.`);
  for (const run of runs) {
    const seconds = run.started_at && run.completed_at ? Math.round((Date.parse(run.completed_at) - Date.parse(run.started_at)) / 1000) : undefined;
    lines.push(`- ${run.name} (${run.app?.slug ?? "?"}): ${run.status}${run.conclusion === null ? "" : `, ${run.conclusion}`}${seconds === undefined ? "" : `, ${seconds}s`}`);
    const output = [run.output?.title, run.output?.summary, run.output?.text].filter((t): t is string => typeof t === "string" && t.trim() !== "").join("\n");
    if (output !== "") lines.push(quote(output.slice(0, 3000)));
  }
  try {
    for (const wf of (await github.workflowRuns(repo, sha)).workflow_runs) {
      const artifacts = (await github.runArtifacts(repo, wf.id)).artifacts.map((a) => `${a.name} (${a.size_in_bytes} bytes${a.expired ? ", expired" : ""})`);
      lines.push(`Workflow run ${wf.name ?? wf.id}: ${wf.status}${wf.conclusion === null ? "" : `, ${wf.conclusion}`}; artifacts: ${artifacts.length === 0 ? "none" : artifacts.join(", ")}`);
    }
    for (const run of runs.filter((r) => r.app?.slug === "github-actions" && r.status === "completed")) {
      const log = await github.jobLog(repo, run.id);
      lines.push(`Last lines of the log of ${run.name}:`, quote(log.split("\n").slice(-80).join("\n").slice(-6000)));
    }
  } catch (error) {
    lines.push(`Actions runs, artifacts and job logs could not be read (${String(error).slice(0, 160)}); the GitHub App needs read access to Actions.`);
  }
  return lines.join("\n");
}

