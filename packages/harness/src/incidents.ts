import { CI_FAILURES, CI_TRIGGERS, ciIncidentKey, DEPENDABOT_LOGIN, dependabotPrKey, type GitHubClient, type WorkflowRun } from "@formica/connectors";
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
  | "workflowRunsOfSuite"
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

/** GitHub Actions の App の slug。Actions の check suite は workflow の run を一つ持つ。 */
const ACTIONS = "github-actions";

/** run が既定のブランチに入った変更で、同じリポジトリのコードから走ったなら undefined、違えば断る理由。 */
export function ciRunRefusal(run: WorkflowRun, repo: string, branch: string, sha: string): string | undefined {
  const name = run.path ?? run.name ?? String(run.id);
  if (!CI_TRIGGERS.includes(run.event ?? "")) return `The workflow run ${name} was started by ${run.event ?? "an unknown event"}, not by a push to ${branch}; anyone who can comment or schedule can start such runs on ${branch}.`;
  if (run.head_repository?.full_name !== repo) return `The workflow run ${name} ran code from ${run.head_repository?.full_name ?? "an unknown repository"}, not from ${repo}.`;
  if (run.head_branch !== branch || run.head_sha !== sha) return `The workflow run ${name} ran on ${run.head_branch ?? "?"} at ${(run.head_sha ?? "?").slice(0, 12)}, not on ${branch} at ${sha.slice(0, 12)}.`;
  return undefined;
}

/** run の workflow。名前は workflow のファイルの中で変えられるので、ファイルの path を先に使う。 */
const workflowOf = (run: WorkflowRun): string => run.path ?? run.name ?? String(run.workflow_id ?? run.id);

/**
 * 既定のブランチの CI の失敗のイベントを Issue にしてよいかを GitHub で確かめ、workflow ごとの障害の鍵を返す。だめなら理由を返す。
 * CI として数える App は固定層の rules.ci.apps のものだけで、commit は既定のブランチの上になければならない。Actions の suite は、
 * webhook が何で走ったかを載せないので、check suite の ID から workflow の run を引き、push か merge_group で同じリポジトリの
 * コードから走って落ちたものだけを受ける。Actions のほかの App は run を持たず、何で走ったかを GitHub から読めない。固定層が
 * rules.ci.apps に書いた App は、既定のブランチへの push でだけ走るものとして信じ、App ごとの鍵にする。
 */
export async function verifyCiFailure(
  github: Pick<GitHubClient, "defaultBranch" | "compareCommits" | "workflowRunsOfSuite">,
  event: FormicaEvent,
  ciApps: readonly string[],
): Promise<{ readonly incident: string } | string> {
  const repo = String(event.refs.repo);
  const sha = String(event.refs.commit);
  const app = String(event.refs.ciApp);
  if (!ciApps.includes(app)) return `${app} is not a CI App the fixed layer counts (rules.ci.apps).`;
  const off = await notOnDefaultBranch(github, repo, sha);
  if (off !== undefined) return off;
  const branch = await github.defaultBranch(repo);
  if (event.refs.branch !== branch) return `The check suite ran on ${String(event.refs.branch)}, not on ${repo}'s default branch ${branch}.`;
  if (app !== ACTIONS) return { incident: ciIncidentKey(repo, branch, app) };
  const suite = event.refs.checkSuite;
  if (suite === undefined) return "The event names no check suite, so formica cannot tell what started the run.";
  const run = (await github.workflowRunsOfSuite(repo, suite)).workflow_runs.find((r) => r.check_suite_id === suite);
  if (run === undefined) return `No workflow run belongs to the check suite ${suite}.`;
  const refused = ciRunRefusal(run, repo, branch, sha);
  if (refused !== undefined) return refused;
  if (run.status !== "completed" || !CI_FAILURES.includes(run.conclusion ?? "")) return `The workflow run ${workflowOf(run)} did not fail; it is ${run.status}${run.conclusion === null ? "" : `, ${run.conclusion}`}.`;
  return { incident: ciIncidentKey(repo, branch, workflowOf(run)) };
}

/**
 * 見回りの結果。unknown は、読めなかったか読み切れなかったので、Issue を持つ障害の信号が消えたかを決められない鍵の頭。passing は、
 * 既定のブランチの最新の commit で通った CI の障害の鍵。CI の障害は passing にあるときだけ消えたとみなす。走っていない workflow や
 * 終わっていない workflow は、通ったとも落ちたとも分からない。
 */
export type Sweep = { readonly signals: FoundSignal[]; readonly unreadable: string[]; readonly unknown: string[]; readonly passing: string[] };

/**
 * 見回りで、webhook を取りこぼした信号と、webhook の無い信号を GitHub から拾う。開いている Dependabot と code scanning の alert、
 * 既定のブランチの最新の commit の CI、開いている Dependabot の PR。イベントの id は日と信号から決めるので、同じ日に何度見回っても
 * 同じイベントになる。CI は固定層の rules.ci.apps の App の suite だけを数え、Actions の suite は push か merge_group で同じ
 * リポジトリのコードから走った run のものだけを数える。Dependabot の PR は、同じ package の alert が開いていれば拾わない。alert の
 * 障害の Issue がその package を上げるので、PR も Issue にすると同じ上げに Issue が二つ立つ。
 */
export async function findSignals(github: IncidentGitHub, repo: string, ciApps: readonly string[], now: Date): Promise<Sweep> {
  const day = now.toISOString().slice(0, 10);
  const at = now.toISOString();
  const signals: FoundSignal[] = [];
  const unreadable: string[] = [];
  const unknown: string[] = [];
  const passing: string[] = [];
  const event = (id: string, type: string, name: FormicaEvent["actor"] & { kind: "system" }, refs: FormicaEvent["refs"]): FormicaEvent => ({
    id: `sweep:${day}:${id}`,
    source: "github",
    type,
    occurredAt: at,
    actor: name,
    refs,
  });
  const branch = await github.defaultBranch(repo);
  const alerted = new Set<string>();
  try {
    const alerts = await github.openDependabotAlerts(repo);
    // 頁を読み切れなければ、載らなかった alert を消えたと数えない。
    if (!alerts.complete) unknown.push(`github-dependabot:${repo}#`);
    for (const alert of alerts.items) {
      if (alert.dependency?.package?.name !== undefined) alerted.add(alert.dependency.package.name);
      signals.push({
        event: event(`${repo}:dependabot#${alert.number}`, "github.security_alert.dependabot", { kind: "system", name: "github-security" }, { repo, alert: `dependabot#${alert.number}`, incident: `github-dependabot:${repo}#${alert.number}` }),
        what: `open Dependabot alert #${alert.number} (${alert.security_advisory?.severity ?? "?"})`,
      });
    }
  } catch (error) {
    unreadable.push(`Dependabot alerts (${String(error).slice(0, 400)})`);
    unknown.push(`github-dependabot:${repo}#`);
  }
  try {
    const alerts = await github.openCodeScanningAlerts(repo, branch);
    if (!alerts.complete) unknown.push(`github-code_scanning:${repo}#`);
    for (const alert of alerts.items) {
      signals.push({
        event: event(`${repo}:code_scanning#${alert.number}`, "github.security_alert.code_scanning", { kind: "system", name: "github-security" }, { repo, alert: `code_scanning#${alert.number}`, incident: `github-code_scanning:${repo}#${alert.number}` }),
        what: `open code scanning alert #${alert.number} (${alert.rule?.security_severity_level ?? "no security severity"})`,
      });
    }
  } catch (error) {
    unreadable.push(`code scanning alerts (${String(error).slice(0, 400)})`);
    unknown.push(`github-code_scanning:${repo}#`);
  }
  try {
    const [head] = await github.recentCommits(repo, branch, 1);
    const suites = head === undefined ? [] : (await github.checkSuites(repo, head.sha)).check_suites.filter((s) => s.app !== null && ciApps.includes(s.app.slug));
    // 最新の commit の CI が一つも走っていないか、終わっていなければ、CI の障害が消えたかは分からない。
    if (head === undefined || suites.length === 0 || suites.some((s) => s.status !== "completed")) unknown.push(`ci:${repo}@`);
    const runs = head === undefined || !suites.some((s) => s.app?.slug === ACTIONS) ? [] : (await github.workflowRuns(repo, head.sha)).workflow_runs;
    for (const suite of suites) {
      if (head === undefined || suite.status !== "completed") continue;
      const app = suite.app!.slug;
      const run = app === ACTIONS ? runs.find((r) => r.check_suite_id !== undefined && r.check_suite_id === suite.id) : undefined;
      // Actions の suite は、push か merge_group で同じリポジトリのコードから走った run のものだけを数える。
      if (app === ACTIONS && (run === undefined || ciRunRefusal(run, repo, branch, head.sha) !== undefined)) continue;
      const incident = ciIncidentKey(repo, branch, run === undefined ? app : workflowOf(run));
      if (!CI_FAILURES.includes(suite.conclusion ?? "")) {
        if (suite.conclusion === "success") passing.push(incident);
        continue;
      }
      signals.push({
        event: event(`${repo}:ci@${head.sha}:${suite.id ?? app}`, "github.ci.failed", { kind: "system", name: "github-ci" }, { repo, commit: head.sha, branch, ciApp: app, ...(suite.id === undefined ? {} : { checkSuite: suite.id }), incident }),
        what: `CI ${run === undefined ? `of ${app}` : `workflow ${workflowOf(run)}`} ${suite.conclusion ?? "?"} on the head ${head.sha.slice(0, 12)} of ${branch}`,
      });
    }
  } catch (error) {
    unreadable.push(`the CI of ${branch} (${String(error).slice(0, 400)})`);
    unknown.push(`ci:${repo}@`);
  }
  try {
    const prs = await github.openPullRequests(repo);
    if (!prs.complete) unknown.push(`dependabot-pr:${repo}#`);
    const seen = new Set<string>();
    for (const pr of prs.items) {
      if (pr.user?.login !== DEPENDABOT_LOGIN || pr.user?.type !== "Bot" || pr.head.repo?.full_name !== repo || !pr.head.ref.startsWith("dependabot/")) continue;
      const incident = dependabotPrKey(repo, pr.title, pr.head.ref);
      const name = incident.slice(incident.indexOf("/", `dependabot-pr:${repo}#`.length) + 1);
      // 同じ package の alert が開いていれば、alert の障害が上げる。同じ package を上げ直した PR は、一つの障害の一つのイベントにする。
      if (alerted.has(name) || seen.has(incident)) continue;
      seen.add(incident);
      signals.push({
        event: event(`${repo}:dependabot-pr#${pr.number}`, "github.dependabot_pr.opened", { kind: "system", name: "dependabot" }, { repo, pullRequest: pr.number, commit: pr.head.sha, incident }),
        what: `open Dependabot pull request #${pr.number}`,
      });
    }
  } catch (error) {
    unreadable.push(`pull requests (${String(error).slice(0, 400)})`);
    unknown.push(`dependabot-pr:${repo}#`);
  }
  return { signals, unreadable, unknown, passing };
}
