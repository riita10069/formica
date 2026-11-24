import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineTask, Harness, createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { isStopped, textOf, type CorrelationStore, type FixedLayerRules, type ObjectStore } from "@formica/core";
import type { GitHubClient } from "@formica/connectors";
import { ciKey, originKey, prKey } from "../inbox.ts";
import { replyToRemote, type RemoteReply, type RemoteReplyInput } from "../remote.ts";
import { commitSha } from "@formica/sandbox";
import { withRetries } from "../phases.ts";
import { CiFinished } from "../signals.ts";
import type { RoleRuntime } from "../worker.ts";
import type { RoleDeps } from "./common.ts";

const run = promisify(execFile);
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

/**
 * commit の CI の結果を、決めた App の check suite すべてから決める。一つでも終わっていなければ pending、どれかが
 * success、skipped、neutral のほかで終われば failure、全部が通れば success。決めた App の suite が一つも無ければ pending。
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
  return suites.every((s) => s.conclusion === "success" || s.conclusion === "skipped" || s.conclusion === "neutral") ? "success" : "failure";
}

/** 採点する Job の採否の置き場は、点の置き場の decision.json だけ。ほかの場所を指させない。 */
const DECISION_KEY = /^evaluations\/scores\/[a-z0-9-]{1,40}\/decision\.json$/;

/** Meta の候補を merge してよいか。採点する Job の決定がこの commit を採るとなっていれば undefined を返す。 */
export async function mergeRefusal(objects: ObjectStore, decisionKey: string, sha: string, files: readonly string[]): Promise<string | undefined> {
  if (!DECISION_KEY.test(decisionKey)) return `${decisionKey} is not where the scorer writes its decisions`;
  const text = textOf(await objects.get(decisionKey));
  if (text === undefined) return "the scorer has not decided";
  const decision = JSON.parse(text) as { sha?: string; allow?: boolean; paths?: string[] };
  if (decision.sha !== sha) return `the scorer decided about ${String(decision.sha)}, not ${sha}`;
  if (decision.allow !== true) return "the scorer did not adopt the change";
  // 採点する Job が数えた path は、Meta が渡した土台からの差分。土台をずらすと数える path が減るので、GitHub が数えた PR の
  // path がすべて、採点する Job が見た path に入っているときだけ merge する。
  const seen = new Set(decision.paths ?? []);
  const unseen = files.filter((f) => !seen.has(f));
  if (unseen.length > 0) return `the pull request changes ${unseen.slice(0, 5).join(", ")}, which the scorer did not see`;
  return undefined;
}

/**
 * publish の操作のあとで、CI が通ればそのまま merge するか。formica 自身のリポジトリは、採点する Job の決定を照らす
 * merge の操作でしか merge しない。Inner Loop の task が formica のリポジトリに流れても、採否の関門を抜けないようにする。
 */
export function publishMerges(request: { readonly repo: string; readonly merge?: boolean }, formicaRepo: string): boolean {
  return request.merge !== false && request.repo !== formicaRepo;
}

/** publisher の操作を止めている停止スイッチ。止まっていなければ undefined。 */
export function stoppedFor(rules: FixedLayerRules, repo: string, formicaRepo: string): string | undefined {
  const loop = repo === formicaRepo ? "meta" : "inner";
  return isStopped(rules, loop) ? `the ${loop === "meta" ? "Harness Improvement" : "Inner"} Loop was stopped by the fixed layer` : undefined;
}

/** CI が通った commit の記録の鍵。publisher だけが書き、merge の前に確かめる。 */
export const ciPassedKey = (repo: string, sha: string): string => `ci-passed:${repo}@${sha}`;

/** コメントの先が、publisher が作った PR か、その PR が閉じようとした元の Issue かを、PR を作ったときの記録から決める。 */
export async function commentTargets(events: CorrelationStore, repo: string, issue: number): Promise<{ ownPullRequest: boolean; originIssue: boolean }> {
  return {
    ownPullRequest: (await events.find(prKey(repo, issue))) !== undefined,
    originIssue: (await events.find(originKey(repo, issue))) !== undefined,
  };
}

export type PublishRequest =
  | { readonly op: "base"; readonly repo: string; readonly branch: string }
  | {
      readonly op: "publish";
      readonly repo: string;
      readonly bundleKey: string;
      readonly sha: string;
      readonly branch: string;
      readonly title: string;
      readonly body: string;
      readonly issue?: number;
      /** false なら CI を待つが merge しない。Harness Improvement Loop は再生で採否を決めてから merge する。 */
      readonly merge?: boolean;
    }
  /** Meta の候補の merge。decisionKey は、固定層の採点する Job が書いた採否の置き場。 */
  | { readonly op: "merge"; readonly repo: string; readonly pr: number; readonly sha: string; readonly decisionKey: string }
  | { readonly op: "comment"; readonly repo: string; readonly issue: number; readonly body: string }
  | { readonly op: "issue"; readonly repo: string; readonly title: string; readonly body: string };

type State =
  | { phase: "start" }
  | { phase: "pr" }
  | { phase: "merge"; pr: number; signalKey: string; deadline?: number }
  | { phase: "done"; reply: RemoteReply };

/**
 * publisher の役割。builder は push しないので、publisher が sandbox から受け取った git bundle を harness の側で push し、
 * PR を作り、CI の結果を signal で待ってから merge する。待つ間は Pod を持たない。GitHub のトークンは publisher の Pod にだけ
 * つながる Secret にあり、git には環境変数の設定として渡して、コマンドの引数にもファイルにも書かない。
 * 手順が決まった仕事なので、モデルを使わない。どの操作も Cedar の出力のポリシーで確かめる。
 */
export function publisherRole(deps: RoleDeps): RoleRuntime {
  const { github, git, events } = deps;
  if (github === undefined || git === undefined || events === undefined) throw new Error("publisher needs GitHub and the event store");

  const formicaRepo = deps.formicaRepo;
  const appLogin = deps.appLogin ?? "formica[bot]";
  if (formicaRepo === undefined) throw new Error("the publisher needs FORMICA_REPO to keep formica's own repository behind the scorer's decision");
  const allow = (decision: { allowed: boolean; reasons: readonly string[]; errors: readonly string[] }, what: string) => {
    if (!decision.allowed) throw new Error(`The trust policy refuses ${what}: ${[...decision.reasons, ...decision.errors].join(", ") || "no policy permits it"}`);
  };

  /** git に渡すトークンは環境変数の設定にする。ps に出る引数にも、ディスクの設定にも残さない。 */
  const gitEnv = async (home: string) => {
    const token = await git.token();
    return {
      PATH: process.env.PATH ?? "",
      HOME: home,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "http.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
      GIT_CONFIG_KEY_1: "core.hooksPath",
      GIT_CONFIG_VALUE_1: "/dev/null",
    };
  };
  const remote = (repo: string) => `${git.baseUrl.replace(/\/$/, "")}/${repo}.git`;

  return {
    role: "publisher",
    async open(session, context: Context) {
      const services = session.services;
      const Publish = withRetries(defineTask<RemoteReplyInput, State, null>({
        name: "formica.publish",
        version: 1,
        initial: () => ({ phase: "start" }),
        phases: {
          start: async (task, runtime, ctx) => {
            const request = task.input.entry?.data as unknown as PublishRequest;
            // 依頼の SHA と branch は builder の sandbox から来るので、git の引数として読まれない形だけを受ける。
            if (request.op === "publish" || request.op === "merge") commitSha(request.sha);
            if ("branch" in request && (!/^[A-Za-z0-9._/-]{1,200}$/.test(request.branch) || request.branch.startsWith("-") || request.branch.includes(".."))) {
              throw new Error(`Not a branch name: ${request.branch.slice(0, 80)}`);
            }
            const policy = deps.policy();
            let next: State;
            // publisher は guard を通らない task なので、停止スイッチを自分で確かめる。formica 自身のリポジトリへの操作は
            // Harness Improvement Loop の、それ以外は Inner Loop のスイッチで止まる。
            const stopped = stoppedFor(deps.rules(), request.repo, formicaRepo);
            if (stopped !== undefined) {
              await runtime.commit(() => ({ status: "running", checkpoint: { phase: "done", reply: { status: "unanswered", reason: stopped } } }), ctx);
              return;
            }
            if (request.op === "base") {
              const dir = await mkdtemp(join(tmpdir(), "formica-base-"));
              try {
                const env = await gitEnv(dir);
                await run("git", ["clone", "-q", "--branch", request.branch, remote(request.repo), join(dir, "repo")], { env });
                const sha = (await run("git", ["-C", join(dir, "repo"), "rev-parse", "HEAD"], { env })).stdout.trim();
                await run("git", ["-C", join(dir, "repo"), "bundle", "create", "-q", join(dir, "base.bundle"), "HEAD", request.branch], { env });
                const bundleKey = `bases/${request.repo}/${sha}.bundle`;
                await deps.objects.put(bundleKey, await readFile(join(dir, "base.bundle")));
                next = { phase: "done", reply: { status: "done", result: { sha, bundleKey } } };
              } finally {
                await rm(dir, { recursive: true, force: true });
              }
            } else if (request.op === "comment") {
              // 自分の PR か元の Issue かは、依頼の申告ではなく、publisher が PR を作ったときの記録から決める。
              const targets = await commentTargets(events, request.repo, request.issue);
              allow(policy.authorizeOutput({ role: "publisher", action: "github_comment", repo: request.repo, ...targets }), "the comment");
              // 書いたあと checkpoint を進める前に落ちると、この phase はやり直される。本文に task の印を入れ、もう書いてあれば
              // 二度目は書かない。印は誰でも書けるので、App が書いたものだけを数える。
              await commentOnce(github, request.repo, request.issue, request.body, publishMark(services.sessionId, task.id), appLogin);
              next = { phase: "done", reply: { status: "done" } };
            } else if (request.op === "merge") {
              allow(policy.authorizeOutput({ role: "publisher", action: "github_merge_pr", repo: request.repo }), "the merge");
              // CI が通った commit でなければ merge しない。依頼した側の判断には頼らない。
              // 記録は publisher 自身が CI の結果を確かめたときに書くもの。ほかの session が書いた記録は数えない。
              const passed = await events.find(ciPassedKey(request.repo, request.sha));
              if (passed === undefined || passed.sessionId !== services.sessionId || passed.signalKey !== "ci-passed") throw new Error(`CI has not passed for ${request.sha}; refusing to merge`);
              // 採否は Meta ではなく、固定層の採点する Job が決める。その決定がこの commit を採るとなっていなければ merge しない。
              const refusal = await mergeRefusal(deps.objects, request.decisionKey, request.sha, await github.pullRequestFiles(request.repo, request.pr));
              if (refusal !== undefined) throw new Error(refusal);
              const current = await github.getPullRequest(request.repo, request.pr);
              const mergedSha = current.merged ? "" : (await github.mergePullRequest(request.repo, request.pr, request.sha)).sha;
              next = { phase: "done", reply: { status: "done", result: { pr: request.pr, merged: true, mergedSha } } };
            } else if (request.op === "issue") {
              allow(policy.authorizeOutput({ role: "publisher", action: "github_create_issue", repo: request.repo }), "opening the issue");
              // コメントと同じく、やり直したときは本文の印でいま立てた Issue を探し、二つ目を立てない。
              const created = await openIssueOnce(github, request.repo, { title: request.title, body: request.body }, publishMark(services.sessionId, task.id), appLogin);
              next = { phase: "done", reply: { status: "done", result: { issue: created.number } } };
            } else {
              if (!request.branch.startsWith("formica/")) throw new Error("formica only pushes branches under formica/");
              allow(policy.authorizeOutput({ role: "publisher", action: "github_push", repo: request.repo }), "the push");
              const bundle = await deps.objects.get(request.bundleKey);
              if (bundle === undefined) throw new Error(`bundle ${request.bundleKey} is missing`);
              // CI は push で始まるので、CI の結果を取りこぼさないよう、push の前に commit の SHA で待ち合わせを登録する。
              // 待ち合わせの無い CI の結果は、inbox が捨てる。
              await events.expect(ciKey(request.repo, request.sha), { sessionId: session.sessionId, taskId: task.id, signalKey: `ci-${request.sha.slice(0, 12)}` });
              const dir = await mkdtemp(join(tmpdir(), "formica-push-"));
              try {
                const env = await gitEnv(dir);
                await writeFile(join(dir, "work.bundle"), bundle);
                await run("git", ["init", "-q", join(dir, "repo")], { env });
                await run("git", ["-C", join(dir, "repo"), "fetch", "-q", join(dir, "work.bundle"), request.sha], { env });
                // formica の branch は task ごとのもので、judge の講評のあとの build は前の push を置き換える。
                await run("git", ["-C", join(dir, "repo"), "push", "-q", "--force", remote(request.repo), `${request.sha}:refs/heads/${request.branch}`], { env });
              } finally {
                await rm(dir, { recursive: true, force: true });
              }
              next = { phase: "pr" };
            }
            await runtime.commit(() => ({ status: "running", checkpoint: next }), ctx);
          },
          pr: async (task, runtime, ctx) => {
            const request = task.input.entry?.data as unknown as Extract<PublishRequest, { op: "publish" }>;
            allow(deps.policy().authorizeOutput({ role: "publisher", action: "github_create_pr", repo: request.repo }), "opening the pull request");
            const open = await github.listPullRequests(request.repo, `${request.repo.split("/")[0]}:${request.branch}`);
            const pr =
              open[0] ??
              (await github.createPullRequest(request.repo, {
                title: request.title,
                head: request.branch,
                base: "main",
                body: `${request.body}${request.issue === undefined ? "" : `\n\nCloses #${request.issue}`}`,
              }));
            // 閉じられたときに知らせる先は、この PR を頼んだ task。
            await events.expect(prKey(request.repo, pr.number), { sessionId: task.input.replyTo.sessionId, taskId: task.input.replyTo.taskId, signalKey: "closed" });
            if (request.issue !== undefined) {
              await events.expect(originKey(request.repo, request.issue), { sessionId: task.input.replyTo.sessionId, taskId: task.input.replyTo.taskId, signalKey: "origin" });
            }
            const signalKey = `ci-${request.sha.slice(0, 12)}`;
            await runtime.commit(
              () => ({ status: "sleeping", signals: [CiFinished.key(signalKey)], until: runtime.now() + 2 * HOUR, checkpoint: { phase: "merge", pr: pr.number, signalKey } }),
              ctx,
            );
          },
          merge: async (task, runtime, ctx) => {
            if (task.state.status !== "running" || task.state.checkpoint.phase !== "merge") return;
            const { pr, signalKey } = task.state.checkpoint;
            const request = task.input.entry?.data as unknown as Extract<PublishRequest, { op: "publish" }>;
            const signalled = await runtime.readSignal(CiFinished, signalKey, ctx);
            const deadline = task.state.checkpoint.deadline ?? runtime.now() + 2 * HOUR;
            // 一つの suite の知らせで決めない。GitHub Actions は workflow ごとに suite を作るので、決めた App の suite が
            // すべて終わるまで待ち、全部の結果で決める。
            const state =
              signalled !== undefined && "value" in signalled ? { value: { conclusion: await ciConclusion(github, request.repo, request.sha, deps.rules().ci.apps) } } : signalled;
            if (state !== undefined && "value" in state && state.value.conclusion === "pending") {
              if (runtime.now() < deadline) {
                return void (await runtime.sleepUntil(runtime.now() + MINUTE, { phase: "merge", pr, signalKey, deadline }, ctx));
              }
            }
            let reply: RemoteReply;
            if (state === undefined || !("value" in state) || state.value.conclusion === "pending") {
              reply = { status: "unanswered", reason: "CI did not report in time", result: { pr } };
            } else if (state.value.conclusion !== "success" || !publishMerges(request, formicaRepo) || stoppedFor(deps.rules(), request.repo, formicaRepo) !== undefined) {
              // formica 自身のリポジトリへの変更は、ここでは merge しない。採点する Job の決定を照らす merge の操作だけが merge する。
              // あとで merge を頼まれたときに確かめられるよう、CI が通った commit を記録する。
              if (state.value.conclusion === "success") await events.expect(ciPassedKey(request.repo, request.sha), { sessionId: services.sessionId, taskId: task.id, signalKey: "ci-passed" });
              reply = { status: "done", result: { pr, ci: state.value.conclusion, merged: false } };
            } else {
              allow(deps.policy().authorizeOutput({ role: "publisher", action: "github_merge_pr", repo: request.repo }), "the merge");
              const current = await github.getPullRequest(request.repo, pr);
              const mergedSha = current.merged ? "" : (await github.mergePullRequest(request.repo, pr, request.sha)).sha;
              reply = { status: "done", result: { pr, ci: "success", merged: true, mergedSha } };
            }
            await runtime.commit(() => ({ status: "running", checkpoint: { phase: "done", reply } }), ctx);
          },
          done: async (task, runtime, ctx) => {
            if (task.state.status !== "running" || task.state.checkpoint.phase !== "done") return;
            await replyToRemote(services, task.input.replyTo, task.id, task.state.checkpoint.reply);
            await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
          },
        },
        abort: async (task, runtime, ctx) => {
          await replyToRemote(services, task.input.replyTo, task.id, { status: "aborted", reason: "aborted" });
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
        },
      }), {
        // GitHub や git が何度やり直しても失敗したら、依頼した task に答えられなかったと返す。返さないと、その task は眠り続ける。
        giveUp: async (_task, runtime, error, ctx) => {
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "done", reply: { status: "unanswered", reason: `the publisher failed: ${String(error).slice(0, 500)}` } } }), ctx);
        },
        ...(deps.log === undefined ? {} : { log: deps.log }),
      });
      const registry = createRegistry();
      registry.install(defineExtension({ name: "formica.publisher", tasks: [session.replyTask, Publish] }));
      const harness = await Harness.open(session.storage, { models: deps.models, registry, onWake: session.onWake, ...(deps.now === undefined ? {} : { now: deps.now }) }, context);
      const root = await harness.root(context);
      return {
        harness,
        conversationFor: () => Promise.resolve(root.id),
        abort: (_reason, ctx) => root.abort(ctx, { background: true }),
        requestTask: (input) => ({ task: Publish, input: input as unknown as JsonValue }),
      };
    },
  };
}

/** publisher の一つの task が GitHub に書くものの印。やり直したときに、もう書いたものを見つける。 */
export const publishMark = (sessionId: string, taskId: number | string) => `<!-- formica-publish:${sessionId}:${taskId} -->`;

type IssueWriter = Pick<GitHubClient, "issueComments" | "createIssueComment" | "recentIssues" | "createIssue">;

/**
 * 印の付いたコメントを formica の App がもう書いていれば、二度目は書かない。印は session と task の番号から予想でき、人も
 * ほかの App も真似て書けるので、formica の App の login で書いたものだけを数える。
 */
export async function commentOnce(github: IssueWriter, repo: string, issue: number, body: string, mark: string, appLogin: string): Promise<void> {
  const written = (await github.issueComments(repo, issue)).some((c) => c.login === appLogin && c.body.includes(mark));
  if (!written) await github.createIssueComment(repo, issue, `${body}\n\n${mark}`);
}

/** 印の付いた Issue を formica の App がもう立てていれば、それを返す。 */
export async function openIssueOnce(github: IssueWriter, repo: string, issue: { title: string; body: string }, mark: string, appLogin: string): Promise<{ number: number }> {
  const found = (await github.recentIssues(repo)).find((i) => i.user?.login === appLogin && (i.body ?? "").includes(mark));
  return found ?? (await github.createIssue(repo, { title: issue.title, body: `${issue.body}\n\n${mark}` }));
}
