import { DEPENDABOT_LOGIN, type GitHubClient } from "@formica/connectors";
import type { FormicaEvent } from "@formica/core";
import { quote } from "@formica/policy";
import { ciReport } from "./ci.ts";

/**
 * triage が障害を調べ、見回りで見つける道具の中身。どれも GitHub を読むだけで、返す文章は製品のコードや上流の誰かが書いたものを
 * 含むので、引用として渡す。docs/incidents.md の「見つける」と「調べる」。
 */

type IncidentGitHub = Pick<
  GitHubClient,
  | "checkRuns"
  | "workflowRuns"
  | "runArtifacts"
  | "jobLog"
  | "checkSuites"
  | "compareCommits"
  | "defaultBranch"
  | "recentCommits"
  | "dependabotAlert"
  | "openDependabotAlerts"
  | "codeScanningAlert"
  | "openCodeScanningAlerts"
  | "openPullRequests"
  | "getPullRequest"
  | "pullRequestFiles"
>;

/** commit が既定のブランチの上にあれば undefined、無ければ断る理由。fork の PR の branch は main と名乗れる。 */
export async function notOnDefaultBranch(github: Pick<GitHubClient, "defaultBranch" | "compareCommits">, repo: string, sha: string): Promise<string | undefined> {
  if (!/^[0-9a-f]{40}$/.test(sha)) return `${sha} is not a full commit SHA.`;
  const branch = await github.defaultBranch(repo);
  const compared = await github.compareCommits(repo, sha, branch).catch(() => undefined);
  if (compared?.status === "identical" || compared?.status === "ahead") return undefined;
  return `${sha.slice(0, 12)} is not on ${repo}'s default branch ${branch}.`;
}

/** Dependabot が同じリポジトリから開いた PR なら undefined、ほかの PR なら断る理由。 */
export async function notDependabotPullRequest(github: Pick<GitHubClient, "getPullRequest">, repo: string, number: number): Promise<string | undefined> {
  const pr = (await github.getPullRequest(repo, number)) as { user?: { login?: string; type?: string } | null; head?: { ref?: string; repo?: { full_name?: string } | null } };
  if (pr.user?.login === DEPENDABOT_LOGIN && pr.user?.type === "Bot" && pr.head?.repo?.full_name === repo && pr.head.ref?.startsWith("dependabot/") === true) return undefined;
  return `${repo}#${number} is not a pull request Dependabot opened from this repository.`;
}

/** read_ci。既定のブランチの commit か、Dependabot の PR の head だけを読む。ほかの PR の CI は、その PR を書いた人のコードが出す。 */
export async function readCi(github: IncidentGitHub, repo: string, sha: string, pullRequest?: number): Promise<string> {
  const refusal = pullRequest === undefined ? await notOnDefaultBranch(github, repo, sha) : await notDependabotPullRequest(github, repo, pullRequest);
  if (refusal !== undefined) return refusal;
  if (pullRequest !== undefined && (await github.getPullRequest(repo, pullRequest)).head.sha !== sha) return `${sha.slice(0, 12)} is not the head of ${repo}#${pullRequest}.`;
  return ciReport(github, repo, sha);
}

/** read_alert。Dependabot と code scanning の alert の、直すのに要るところだけを書く。 */
export async function readAlert(github: IncidentGitHub, repo: string, alert: string): Promise<string> {
  const match = /^(dependabot|code_scanning)#(\d+)$/.exec(alert);
  if (match === null) return `${alert} is not dependabot#<number> or code_scanning#<number>.`;
  const number = Number(match[2]);
  if (match[1] === "dependabot") {
    const a = (await github.dependabotAlert(repo, number)) as {
      state?: string;
      dependency?: { package?: { ecosystem?: string; name?: string }; manifest_path?: string; scope?: string };
      security_advisory?: { ghsa_id?: string; cve_id?: string | null; severity?: string; summary?: string; description?: string };
      security_vulnerability?: { vulnerable_version_range?: string; first_patched_version?: { identifier?: string } | null };
    };
    return [
      `Dependabot alert #${number} on ${repo}: ${a.state ?? "?"}.`,
      `Package: ${a.dependency?.package?.ecosystem ?? "?"} ${a.dependency?.package?.name ?? "?"} in ${a.dependency?.manifest_path ?? "?"} (${a.dependency?.scope ?? "?"} dependency).`,
      `Vulnerable versions: ${a.security_vulnerability?.vulnerable_version_range ?? "?"}. First patched version: ${a.security_vulnerability?.first_patched_version?.identifier ?? "none yet"}.`,
      `Advisory ${a.security_advisory?.ghsa_id ?? "?"}${a.security_advisory?.cve_id ? ` (${a.security_advisory.cve_id})` : ""}, severity ${a.security_advisory?.severity ?? "?"}:`,
      quote(`${a.security_advisory?.summary ?? ""}\n\n${(a.security_advisory?.description ?? "").slice(0, 3000)}`),
    ].join("\n");
  }
  const a = (await github.codeScanningAlert(repo, number)) as {
    state?: string;
    rule?: { id?: string; name?: string; security_severity_level?: string | null; severity?: string | null; description?: string; help?: string | null };
    tool?: { name?: string };
    most_recent_instance?: { ref?: string; location?: { path?: string; start_line?: number; end_line?: number }; message?: { text?: string } };
  };
  const where = a.most_recent_instance?.location;
  return [
    `Code scanning alert #${number} on ${repo}: ${a.state ?? "?"}, found by ${a.tool?.name ?? "?"} on ${a.most_recent_instance?.ref ?? "?"}.`,
    `Rule ${a.rule?.id ?? "?"} (${a.rule?.name ?? ""}), security severity ${a.rule?.security_severity_level ?? "none"}, rule severity ${a.rule?.severity ?? "?"}.`,
    `Location: ${where?.path ?? "?"}:${where?.start_line ?? "?"}${where?.end_line !== undefined && where.end_line !== where.start_line ? `-${where.end_line}` : ""}.`,
    quote(`${a.most_recent_instance?.message?.text ?? ""}\n\n${a.rule?.description ?? ""}\n\n${(a.rule?.help ?? "").slice(0, 3000)}`),
  ].join("\n");
}

/** read_dependabot_pr。題、変えるファイル、CI の結果。本文は上流のリリースノートで、上流の誰でも書けるので読まない。 */
export async function readDependabotPr(github: IncidentGitHub, repo: string, number: number): Promise<string> {
  const refusal = await notDependabotPullRequest(github, repo, number);
  if (refusal !== undefined) return refusal;
  const pr = (await github.getPullRequest(repo, number)) as { title?: string; state?: string; head: { sha: string } };
  const files = await github.pullRequestFiles(repo, number);
  const suites = (await github.checkSuites(repo, pr.head.sha)).check_suites.map((s) => `${s.app?.slug ?? "?"}: ${s.status}${s.conclusion === null ? "" : `, ${s.conclusion}`}`);
  return [
    `Dependabot pull request ${repo}#${number} (${pr.state ?? "?"}) at ${pr.head.sha}:`,
    quote((pr.title ?? "").slice(0, 200)),
    `Files: ${files.slice(0, 30).join(", ")}${files.length > 30 ? `, and ${files.length - 30} more` : ""}.`,
    `CI: ${suites.length === 0 ? "no check suites yet" : suites.join("; ")}. Read the logs with read_failed_ci and this pull request's number.`,
  ].join("\n");
}

/** recent_changes。既定のブランチに最近入った commit。障害の始まりと突き合わせる。 */
export async function recentChanges(github: IncidentGitHub, repo: string, count = 20): Promise<string> {
  const branch = await github.defaultBranch(repo);
  const commits = await github.recentCommits(repo, branch, count);
  return [
    `The latest ${commits.length} commit(s) on ${repo}'s default branch ${branch}, newest first:`,
    quote(commits.map((c) => `${c.sha.slice(0, 12)} ${c.commit.committer?.date ?? c.commit.author?.date ?? "?"} ${c.author?.login ?? "?"}: ${c.commit.message.split("\n")[0]!.slice(0, 160)}`).join("\n")),
  ].join("\n");
}

/** 見回りで見つけた信号。webhook と同じ形のイベントにして、open_incident_issue に同じ道で渡す。 */
export type FoundSignal = { readonly event: FormicaEvent; readonly what: string };

const CI_FAILURES = ["failure", "timed_out", "startup_failure", "action_required"];

/**
 * 見回りで、webhook を取りこぼした信号と、webhook の無い信号を GitHub から拾う。開いている Dependabot と code scanning の alert、
 * 既定のブランチの最新の commit の CI、開いている Dependabot の PR。イベントの id は日と信号から決めるので、同じ日に何度見回っても
 * 同じイベントになる。CI は固定層の rules.ci.apps の App の suite だけを数える。
 */
export async function findSignals(github: IncidentGitHub, repo: string, ciApps: readonly string[], now: Date): Promise<{ readonly signals: FoundSignal[]; readonly unreadable: string[] }> {
  const day = now.toISOString().slice(0, 10);
  const at = now.toISOString();
  const signals: FoundSignal[] = [];
  const unreadable: string[] = [];
  const event = (id: string, type: string, name: FormicaEvent["actor"] & { kind: "system" }, refs: FormicaEvent["refs"]): FormicaEvent => ({
    id: `sweep:${day}:${id}`,
    source: "github",
    type,
    occurredAt: at,
    actor: name,
    refs,
  });
  const branch = await github.defaultBranch(repo);
  try {
    for (const alert of await github.openDependabotAlerts(repo)) {
      signals.push({
        event: event(`${repo}:dependabot#${alert.number}`, "github.security_alert.dependabot", { kind: "system", name: "github-security" }, { repo, alert: `dependabot#${alert.number}`, incident: `github-dependabot:${repo}#${alert.number}` }),
        what: `open Dependabot alert #${alert.number} (${alert.security_advisory?.severity ?? "?"})`,
      });
    }
  } catch (error) {
    unreadable.push(`Dependabot alerts (${String(error).slice(0, 400)})`);
  }
  try {
    for (const alert of await github.openCodeScanningAlerts(repo, branch)) {
      signals.push({
        event: event(`${repo}:code_scanning#${alert.number}`, "github.security_alert.code_scanning", { kind: "system", name: "github-security" }, { repo, alert: `code_scanning#${alert.number}`, incident: `github-code_scanning:${repo}#${alert.number}` }),
        what: `open code scanning alert #${alert.number} (${alert.rule?.security_severity_level ?? "no security severity"})`,
      });
    }
  } catch (error) {
    unreadable.push(`code scanning alerts (${String(error).slice(0, 400)})`);
  }
  const [head] = await github.recentCommits(repo, branch, 1);
  if (head !== undefined) {
    const failing = (await github.checkSuites(repo, head.sha)).check_suites.filter((s) => s.app !== null && ciApps.includes(s.app.slug) && s.status === "completed" && CI_FAILURES.includes(s.conclusion ?? ""));
    for (const suite of failing) {
      signals.push({
        event: event(`${repo}:ci@${head.sha}:${suite.app!.slug}`, "github.ci.failed", { kind: "system", name: "github-ci" }, { repo, commit: head.sha, branch, ciApp: suite.app!.slug, incident: `ci:${repo}@${branch}` }),
        what: `CI of ${suite.app!.slug} ${suite.conclusion ?? "?"} on the head ${head.sha.slice(0, 12)} of ${branch}`,
      });
    }
  }
  for (const pr of await github.openPullRequests(repo)) {
    if (pr.user?.login !== DEPENDABOT_LOGIN || pr.user?.type !== "Bot" || pr.head.repo?.full_name !== repo || !pr.head.ref.startsWith("dependabot/")) continue;
    signals.push({
      event: event(`${repo}:dependabot-pr#${pr.number}`, "github.dependabot_pr.opened", { kind: "system", name: "dependabot" }, { repo, pullRequest: pr.number, commit: pr.head.sha, incident: `dependabot-pr:${repo}#${pr.number}` }),
      what: `open Dependabot pull request #${pr.number}`,
    });
  }
  return { signals, unreadable };
}
