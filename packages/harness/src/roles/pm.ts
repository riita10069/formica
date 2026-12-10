import { GitHubError, type GitHubClient } from "@formica/connectors";
import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, defineTask, defineTool, section, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { type FixedLayerRules, isStopped, textOf } from "@formica/core";
import { DESK_TIMEOUT_MS } from "../desk.ts";
import { createPatrol } from "../colleague.ts";
import { createContextExtension } from "../extensions/context.ts";
import { carriesMark, commentOnce, exposureOfAuthor, heldByBuilder, isUrgent, LABELS, latestMarked, MARKS, pushedByBuilder, signal, signaledBy } from "../extensions/github.ts";
import { evaluateLint, formatFindings, parseMarkdown, referencedIssues } from "../lint.ts";
import { withRetries } from "../phases.ts";
import type { RoleRuntime } from "../worker.ts";
import { waitsForBetterSpec } from "./planner.ts";
import { ASK_FIRST_PATH, leaksScenarios, renderSpec, slackPostFacts, SlackDoc, specTexts, summarizeSignals, writesHeadings } from "./spec.ts";
import { asSession, githubExtension, openRole, outputRefusal, type RoleDeps } from "./common.ts";
import { issueOfBranch, LIMIT_MARK, NEEDS_CODEOWNERS_MARK, NEEDS_HUMAN_MARK, reviewVerdict } from "./judge.ts";
import { nextHour, nextWeekday } from "./schedule.ts";

const text = (value: string) => [{ type: "text" as const, text: value }];

/**
 * PM が自分で起きるための task の ID と、担当の付いた Issue の進み具合の覚え書き。人間の PM が「昨日から動いていない」と気づくのと
 * 同じく、builder の PR の head が最後に変わった時刻を覚える。
 */
/**
 * specs は d439882 が Issue ごとに残した、PM が最後に書いた spec の digest。specBodies は、その本文そのもの。書き換えられた
 * spec は、モデルに打ち直させずに、この本文をコードがそのまま書き戻す。
 */
const PmDoc = defineDoc<{ morning: number; weekly: number; watch?: Record<string, { at: number; head: string; waiting?: boolean }>; specs?: Record<string, string>; specBodies?: Record<string, string>; pendingSpecs?: Record<string, string> }>({
  kind: "formica.pm",
  version: 1,
  scope: "session",
  initial: () => ({ morning: 0, weekly: 0 }),
  checkpointWhen: () => false,
});

type Wakeup = { kind: "morning" | "weekly" };
type WakeState = { phase: "wait" } | { phase: "fire"; at: number };

/**
 * 閉じられた PR の Issue に改善を待たせる道具と、改善の知らせを見て待ちを外す道具。PM の会話で使い、試験からも直接呼ぶ。
 */
/** 人の答えを待つ key。Issue ごとに一つで、同じ Issue を二度待たない。 */
/**
 * spec を書くかどうか。最新の spec と同じ中身なら書き直したことにしない。足りないところを埋めずに合図だけを外すと、planner は
 * 同じ spec では立て直さず、合図も無いので PM も呼ばれず、Issue が黙って止まる。違えば、一度きりの印に今の最新の spec の
 * コメントの ID を足して書く。A、B、A と書き直したときも三つ目の A を書き、同じ書き直しを試し直しても一つだけ書く。
 */
export function specToWrite(comments: readonly { readonly id: number; readonly login: string; readonly body: string; readonly edited: boolean }[], self: string, body: string): { kind: "same" } | { kind: "write"; after: number } {
  // 書き換えられたものも含めて最後の spec と比べる。最後の spec が書き換えられていれば、ほかの役割は spec が無いとして止まるので、
  // 同じ中身でも書き直す。
  const latest = comments.filter((c) => c.login === self && c.body.startsWith(MARKS.spec)).at(-1);
  if (latest !== undefined && !latest.edited && (latest.body === body || latest.body.startsWith(`${body}\n\n<!-- formica:once:`))) return { kind: "same" };
  return { kind: "write", after: latest?.id ?? 0 };
}

export const humanWaitKey = (repo: string, number: number) => `human:${repo}#${number}`;

/**
 * 人の答えを期限付きで待つ道具。PM が Issue で人に判断を求めたら、答えが無いまま期限が来たときに PM の会話に知らせが届く。
 * 答えを待つ Issue が ready のまま WIP を使い続けて、ほかの仕事を止めないようにする。待ちは Temporal の期限付きの workflow で、
 * Pod が入れ替わっても続く。答えが来たら止めるが、止め忘れても、知らせを受けた PM が Issue を読み直して判断する。
 */
export function humanWaitTools(deps: RoleDeps, allowed: (repo: string) => string | undefined) {
  const text = (value: string) => [{ type: "text" as const, text: value }];
  const waits = deps.waits?.("pm");
  const waitForHuman = defineTool({
    name: "wait_for_human",
    description:
      "After you ask a person to decide something on an issue, start a deadline. If no trusted person has answered by then, you are told so, and you decide whether to ask again on Slack or to take the issue out of ready with unmark_ready so it stops holding a WIP slot.",
    parameters: obj({ repo: str(), number: int({ minimum: 1 }), hours: int({ minimum: 1, maximum: 336 }) }),
    execute: async (args) => {
      const refusal = allowed(args.repo);
      if (refusal !== undefined) return { output: text(refusal), isError: true };
      if (waits === undefined) return { output: text("Deadlines need Temporal, which this process is not connected to."), isError: true };
      const started = await waits.start(humanWaitKey(args.repo, args.number), args.hours * 3600, { kind: "unanswered", repo: args.repo, number: args.number, hours: args.hours });
      return { output: text(started === "started" ? `Waiting up to ${args.hours} hours for an answer on #${args.number}.` : `You are already waiting for an answer on #${args.number}.`) };
    },
  });
  const stopWaiting = defineTool({
    name: "stop_waiting",
    description: "A trusted person answered on an issue you were waiting on. Stop its deadline.",
    parameters: obj({ repo: str(), number: int({ minimum: 1 }) }),
    execute: async (args) => {
      const refusal = allowed(args.repo);
      if (refusal !== undefined) return { output: text(refusal), isError: true };
      if (waits === undefined) return { output: text("Deadlines need Temporal, which this process is not connected to."), isError: true };
      const result = await waits.settle(humanWaitKey(args.repo, args.number), "pm");
      return { output: text(result === "settled" ? `Stopped waiting on #${args.number}.` : `You were not waiting on #${args.number}.`) };
    },
  });
  return { waitForHuman, stopWaiting };
}

export function harnessWaitTools(deps: RoleDeps, identity: NonNullable<RoleDeps["identity"]>, allowed: (repo: string) => string | undefined) {
  const waitForHarness = defineTool({
    name: "wait_for_harness",
    description: "When a trusted person closed one of the builder's pull requests without merging or reverted it, label its issue formica:blocked until a harness improvement. eventId is the notification's event.",
    parameters: obj({ repo: str(), pullRequest: int({ minimum: 1 }), eventId: str() }),
    execute: async (args) => {
      const refusal = allowed(args.repo);
      if (refusal !== undefined) return { output: text(refusal), isError: true };
      const event = await deps.events?.get(args.eventId);
      const closing = event !== undefined && ["github.pull_request.closed", "github.pull_request.reverted"].includes(event.type);
      if (!closing || event.refs.repo !== args.repo || event.refs.pullRequest !== args.pullRequest) return { output: text("That event is not the closing of this pull request."), isError: true };
      // 人間は失敗した PR を直さずに閉じる。信頼する人が閉じたときだけ、改善を待たせる。stale bot や協力者が閉じても待たせない。
      if (!deps.policy().isTrusted(event.actor)) return { output: text("Only a trusted person's closing makes an issue wait."), isError: true };
      const pr = await identity.github.getPullRequest(args.repo, args.pullRequest);
      const issue = pr.user?.login === deps.colleagues?.builder ? issueOfBranch(pr.head.ref) : undefined;
      if (issue === undefined) return { output: text(`#${args.pullRequest} is not one of the builder's pull requests.`), isError: true };
      // revert された PR の Issue は、merge で閉じている。開き直さないと、改善の知らせも builder の作り直しも届かない。merge せずに
      // 閉じた PR では Closes #N が働かないので、そのとき Issue が閉じているのは人が自分で閉じたときだけ。人が止めた仕事は戻さない。
      if ((await identity.github.getIssue(args.repo, issue)).state === "closed") {
        if (!event.type.endsWith("reverted")) return { output: text(`#${issue} was closed by a person, so it does not wait and is not reopened.`) };
        const reopen = outputRefusal(deps, "pm", "github_reopen_issue", args.repo);
        if (reopen !== undefined) return { output: text(reopen), isError: true };
        await identity.github.reopenIssue(args.repo, issue);
      }
      await signal(identity.github, args.repo, issue, LABELS.blocked, identity.login);
      await commentOnce(identity.github, args.repo, issue, `${WAITING_MARK}\n#${args.pullRequest} was ${event.type.endsWith("reverted") ? "reverted" : "closed without merging"}. This issue waits for a harness improvement and is then implemented again from scratch.`, `waiting:${args.pullRequest}`, identity.login);
      return { output: text(`#${issue} waits for a harness improvement.`) };
    },
  });

  const resume = defineTool({
    name: "resume_issue",
    description: "Take formica:blocked off an issue once the Outer Loop or the Harness Improvement Loop said on it that the harness improved, so the builder implements it again.",
    parameters: obj({ repo: str(), number: int({ minimum: 1 }) }),
    execute: async (args) => {
      const refusal = allowed(args.repo);
      if (refusal !== undefined) return { output: text(refusal), isError: true };
      const improvers = [deps.colleagues?.outer, deps.colleagues?.meta].filter((l): l is string => l !== undefined);
      const trusted = (login: string) => deps.policy().isTrusted({ kind: "person", github: login });
      const comments = await identity.github.issueComments(args.repo, args.number);
      // Harness Improvement Loop を動かしていない間は、人が改善を知らせる。信頼された人の知らせも改善役の知らせとして数える。
      const people = comments.filter((c) => !improvers.includes(c.login) && c.login !== identity.login && trusted(c.login)).map((c) => c.login);
      if (!improvedSinceWaiting(comments, identity.login, [...improvers, ...people])) return { output: text(`#${args.number} has no harness improvement since it started waiting.`), isError: true };
      // 待っている間は WIP に数えないので、ready のまま戻すと上限を越えることがある。越えるなら戻さず、ほかが閉じるのを待たせる。
      const issue = await identity.github.getIssue(args.repo, args.number);
      if (issue.labels.some((l) => l.name === LABELS.ready)) {
        const products = deps.rules().allowlist.repos.filter((r) => r !== deps.formicaRepo);
        const over = (await isUrgent(identity.github, args.repo, issue, deps.colleagues?.triage, trusted)) ? undefined : await overWip(identity.github, products, deps.rules().wip.maxRunningTasks, args.repo, args.number, identity.login, trusted, deps.colleagues?.triage);
        if (over !== undefined) return { output: text(`#${args.number} stays blocked for now: ${over}`), isError: true };
      }
      await identity.github.removeLabel(args.repo, args.number, LABELS.blocked);
      return { output: text(`#${args.number} is unblocked.`) };
    },
  });
  // 諦めた Issue を、改善の知らせのあとで作り直させる。諦めた Issue は閉じないまま残り、人が気づいて手で戻すまで、それに頼る
  // Issue ごと止まっていた。slidev-spot の #27 は、holdout の step の誤りで諦められ、#7 から #10 がその先で待ち続けた。
  const retryGaveUp = defineTool({
    name: "retry_gave_up",
    description: "Take formica:gave-up off an issue once a trusted person, the Outer Loop or the Harness Improvement Loop said on it, after you gave it up, that the harness or the fixed layer improved; it goes back to ready so the builder continues it.",
    parameters: obj({ repo: str(), number: int({ minimum: 1 }) }),
    execute: async (args) => {
      const refusal = allowed(args.repo);
      if (refusal !== undefined) return { output: text(refusal), isError: true };
      const issue = await identity.github.getIssue(args.repo, args.number);
      if (issue.state !== "open" || !issue.labels.some((l) => l.name === LABELS.gaveUp)) return { output: text(`#${args.number} is not an open issue labeled ${LABELS.gaveUp}.`), isError: true };
      const trusted = (login: string) => deps.policy().isTrusted({ kind: "person", github: login });
      const improvers = [deps.colleagues?.outer, deps.colleagues?.meta].filter((l): l is string => l !== undefined);
      const comments = await identity.github.issueComments(args.repo, args.number);
      if (!improvedSinceGivingUp(comments, identity.login, (login) => improvers.includes(login) || trusted(login))) return { output: text(`Nobody said the harness improved on #${args.number} after you gave it up.`), isError: true };
      const products = deps.rules().allowlist.repos.filter((r) => r !== deps.formicaRepo);
      const over = (await isUrgent(identity.github, args.repo, issue, deps.colleagues?.triage, trusted)) ? undefined : await overWip(identity.github, products, deps.rules().wip.maxRunningTasks, args.repo, args.number, identity.login, trusted, deps.colleagues?.triage);
      if (over !== undefined) return { output: text(`#${args.number} stays given up for now: ${over}`), isError: true };
      await identity.github.removeLabel(args.repo, args.number, LABELS.gaveUp);
      if (!issue.labels.some((l) => l.name === LABELS.ready)) await signal(identity.github, args.repo, args.number, LABELS.ready, identity.login);
      return { output: text(`#${args.number} is ready again.`) };
    },
  });
  return { waitForHarness, resume, retryGaveUp };
}

/**
 * PM が諦めたと書いたあとに、改善役か信頼された人が改善を知らせたか。諦めたと書いたコメントは、gave-up を名指す PM の最後のコメント。
 * コメントの id は同じ Issue の中で書いた順に増える。書き換えたコメントは数えない。
 */
export function improvedSinceGivingUp(comments: readonly { readonly id: number; readonly login: string; readonly body: string; readonly edited?: boolean }[], pm: string, improver: (login: string) => boolean): boolean {
  const gaveUp = Math.max(-1, ...comments.filter((c) => c.login === pm && c.body.includes(LABELS.gaveUp)).map((c) => c.id));
  return gaveUp >= 0 && comments.some((c) => c.id > gaveUp && c.login !== pm && c.edited !== true && improver(c.login) && c.body.startsWith(HARNESS_IMPROVED_MARK));
}

/**
 * PM が改善を待たせると書いたあとに、改善役の App が改善を知らせたか。改善の知らせは、書き換えていない改善役のコメントだけを数える。
 */
export function improvedSinceWaiting(comments: readonly { readonly login: string; readonly body: string; readonly edited: boolean }[], pm: string, improvers: readonly string[]): boolean {
  // 印は wait_for_harness と announceImprovement が書く形、つまり本文の頭にあるものだけを、書き換えていないコメントで数える。
  const waiting = comments.findLastIndex((c) => c.login === pm && !c.edited && c.body.startsWith(WAITING_MARK));
  return waiting >= 0 && comments.some((c, i) => i > waiting && improvers.includes(c.login) && !c.edited && c.body.startsWith(HARNESS_IMPROVED_MARK));
}

/**
 * Issue の何回目の試みか。PM が改善を待たせた回数で数え、改善された harness でやり直すたびに一つ増える。
 * 信頼された人が書いた改善の知らせも、一回の試みとして数える。固定層や harness の不具合で予算を使い切った Issue を、人が直したあとに
 * 分けずに作り直させるため。slidev-spot の #6 は、charter の when の誤りで作業が項目 2 で止まり、ブラウザを回し続けて 62 USD を
 * 使った。when を直したあとの作業は 19 USD で予算の 80 USD に届き、PR を出せずに止まった。
 */
export function attemptOf(comments: readonly { readonly login: string; readonly body: string; readonly edited?: boolean }[], pm: string | undefined, trusted?: (login: string) => boolean): number {
  const mine = (c: { readonly edited?: boolean; readonly body: string }, mark: string) => c.edited !== true && c.body.startsWith(mark);
  return comments.filter((c) => (c.login === pm && mine(c, WAITING_MARK)) || (c.login !== pm && trusted?.(c.login) === true && mine(c, HARNESS_IMPROVED_MARK))).length;
}

/** builder の PR がこれだけ動かなければ、PM が担当を外す。 */
export const STALE_HOURS = 24;

/** Outer Loop か Harness Improvement Loop が、改善した harness で取り直してよいと書くコメントの印。 */
export const HARNESS_IMPROVED_MARK = "<!-- formica:harness-improved -->";
/** PM が、閉じられた PR の Issue を改善を待たせると書くコメントの印。 */
export const WAITING_MARK = "<!-- formica:waiting-harness -->";

/**
 * ready にすると WIP の上限を越えるなら、その理由を返す。WIP は、許されたリポジトリで開いている formica:ready の Issue の数で
 * 数える。PR と、ready にしようとしている Issue そのものは数えない。数えるのは GitHub の記録なので、誰が見ても同じ。
 */
export async function overWip(
  github: {
    listIssues(repo: string, query: { state: "open"; labels: readonly string[] }): Promise<readonly { number: number; pull_request?: unknown; labels?: readonly { name: string }[] }[]>;
    labelers?(repo: string, number: number): Promise<Readonly<Record<string, string>>>;
    reopenedBy?(repo: string, number: number): Promise<string | undefined>;
  },
  repos: readonly string[],
  wip: number,
  repo: string,
  number: number,
  pm?: string,
  trusted: (login: string) => boolean = () => false,
  triage?: string,
): Promise<string | undefined> {
  let open = 0;
  // 諦めた Issue と、harness の改善を待つ Issue は、ready のまま開いていても誰も進めないので数えない。数えないのは、その合図を
  // PM の App が付けたときだけ。Issue に書き込める人なら誰でもラベルを付けられ、付けて外せば WIP の上限を越えて ready を積める。
  // ready も PM の App が付けたものだけを数える。builder はほかの人が付けた ready では取らないので、それを数えると、誰も進めない
  // Issue が WIP の枠を埋め、ラベルを付けられるだけの協力者が Inner Loop を止められる。
  const idle = async (target: string, i: { number: number; labels?: readonly { name: string }[] }) => {
    const marks = (i.labels ?? []).map((l) => l.name).filter((n) => n === LABELS.gaveUp || n === LABELS.blocked);
    if (pm === undefined || github.labelers === undefined) return marks.length > 0;
    const by = await github.labelers(target, i.number);
    if (by[LABELS.ready] !== pm || marks.some((m) => by[m] === pm)) return true;
    // 信頼しない人が閉じた Issue を開き直しても、合図のラベルは残る。builder はそういう Issue を取らないので、数えると、開き直す
    // だけで WIP の枠を埋められる。
    const reopener = github.reopenedBy === undefined ? undefined : await github.reopenedBy(target, i.number);
    return reopener !== undefined && reopener !== pm && !trusted(reopener);
  };
  for (const allowed of repos) {
    for (const i of await github.listIssues(allowed, { state: "open", labels: [LABELS.ready] })) {
      if (i.pull_request !== undefined || (allowed === repo && i.number === number) || (await idle(allowed, i))) continue;
      // 緊急の Issue は WIP の枠を使わない。セキュリティの修正や障害の対応が、ほかの仕事の枠を埋めない。
      if (await isUrgent(github, allowed, i, triage, trusted)) continue;
      open++;
    }
  }
  return open >= wip ? `${open} issues are already ready, the WIP limit is ${wip}. Wait for one to close.` : undefined;
}

/**
 * 同じ head のまま、これだけ過ぎたら builder の作業が止まったとみなす。builder は plan の全件が通るまで push しないので、一つの
 * 試みの作業は、固定層の run の上限の数だけ机の期限いっぱいに回っても head を動かさないことがある。STALE_HOURS とその長さの
 * 長いほうを待ち、動いている作業を途中で外して、通した commit を捨てさせない。進み具合は builder が書ける置き場からは読まない。
 * builder のコードは Meta が自動で merge できるので、そこから読むと、上限の効かない builder が自分を外させない経路になる。
 */
export function staleAfterMs(rules: FixedLayerRules): number {
  return Math.max(STALE_HOURS * 3_600_000, rules.budgets.task.maxBuilderRuns * DESK_TIMEOUT_MS);
}

/**
 * builder が持つ Issue の作業が止まったか。前に見た head と今の head が違うか、初めて見るなら、今を覚え直す (note)。同じ head の
 * まま staleMs を過ぎたら止まった (stale)、まだなら fresh。builder が持っていなければ、覚えを消すために note を返す。
 */
export function progressOf(held: boolean, seen: { readonly at: number; readonly head: string; readonly waiting?: boolean } | undefined, head: string, now: number, staleMs = STALE_HOURS * 3_600_000): "note" | "fresh" | "stale" {
  // 前の見回りで人を待っていたなら、待ちが終わってから初めて見た今から数え直す。待っていた間の見回りの時刻から数えると、人が
  // 答えてから見回りの間隔の分だけ短い時間で、直している builder を外す。
  if (!held || seen === undefined || seen.head !== head || seen.waiting === true) return "note";
  return now - seen.at < staleMs ? "fresh" : "stale";
}

/**
 * builder の PR の今の head で、judge が採点を終えて待っているか。人の Code Owner に回したなら human、講評の回数の上限で止めたなら、
 * その PR のどの head でも limit を返す。どれも judge が書いたまま誰も書き換えていない COMMENTED のレビューだけを数える。
 */
export async function judgeHolds(
  github: Pick<GitHubClient, "listReviews">,
  repo: string,
  number: number,
  head: string,
  judge: string | undefined,
  counts: (login: string | undefined) => boolean = () => true,
): Promise<"human" | "limit" | undefined> {
  if (judge === undefined) return undefined;
  const all = await github.listReviews(repo, number);
  const mine = all.filter((r) => r.user?.login === judge && r.state === "COMMENTED" && r.edited !== true && r.commit_id === head);
  // 人に回したあとで、同じ head に変更を求めるレビューが付いていれば、もう人を待っていない。builder が直す番で、止まっていれば
  // 外す。数えないと、直せずに止まった builder が Issue を持ったまま WIP の枠を使い続ける。
  const asked = all.findIndex((r) => mine.includes(r) && ((r.body ?? "").startsWith(NEEDS_HUMAN_MARK) || (r.body ?? "").startsWith(NEEDS_CODEOWNERS_MARK)));
  // 数えるのは、builder が直しの依頼として受けるのと同じく、信頼する人か formica の役割が書いたまま誰も書き換えていない
  // レビューだけ。信頼しない人の変更の依頼で人を待っていないとみなすと、builder は何も直さないまま外されて取り直しを繰り返す。
  const changed = all.slice(asked + 1).some((r) => r.commit_id === head && reviewVerdict(r) === "changes" && r.edited !== true && counts(r.user?.login ?? undefined));
  if (asked !== -1 && !changed) return "human";
  // 講評の回数の上限は PR ごとに一度だけ書かれ、上限のあとに push された head には judge はもう何も書かない。今の head のレビューだけを
  // 見ると、上限のあとに印を付けて push し続ける builder を、進んでいると数えて外せなくなる。上限の印は PR のどの head のものでも数える。
  if (all.some((r) => r.user?.login === judge && r.state === "COMMENTED" && r.edited !== true && (r.body ?? "").startsWith(LIMIT_MARK))) return "limit";
  return undefined;
}

/**
 * Issue から ready の合図を外し、WIP の枠を空ける。spec は残すので、あとで ready に戻せる。builder が持っている Issue は外さない。
 * builder は持った Issue を ready を見ずに作り続けるので、外すと枠だけが空き、WIP の上限を越えて別の Issue が動く。
 */
export async function takeOutOfReady(github: Pick<GitHubClient, "getIssue" | "removeLabel" | "labelers">, repo: string, number: number, builder: string | undefined): Promise<"taken" | "not-ready" | "held"> {
  const issue = await github.getIssue(repo, number);
  const labels = issue.labels.map((l) => l.name);
  if (!labels.includes(LABELS.ready)) return "not-ready";
  if (await heldByBuilder(github, repo, number, labels, builder)) return "held";
  await github.removeLabel(repo, number, LABELS.ready);
  return "taken";
}

/** 最新の spec のコメントが、その本文を載せたものか。commentOnce は末尾に once の印を足すので、それも同じとみなす。 */
export const posted = (latest: string | undefined, body: string): boolean => latest !== undefined && (latest === body || latest.startsWith(`${body}\n\n<!-- formica:once:`));

/**
 * PM の最新の spec が、PM が最後に書いた本文のままかを確かめ、書き換えられたか消されていれば、写しの本文を書き戻す。最後の spec
 * を消されると、ほかの役割は一つ前の版を読み、judge は plan と食い違う spec のまま採点を止める。写しが無ければ、止まった理由を
 * Issue に書く。
 */
export async function restoreSpecBody(
  github: Pick<GitHubClient, "issueComments" | "createIssueComment">,
  login: string,
  repo: string,
  number: number,
  stored: string | undefined,
): Promise<"intact" | "restored" | "lost"> {
  const latestSpec = await latestMarked(github, repo, number, login, MARKS.spec);
  if (latestSpec !== undefined && (stored === undefined || posted(latestSpec, stored))) return "intact";
  const comments = await github.issueComments(repo, number);
  const edited = comments.filter((c) => c.login === login && c.body.startsWith(MARKS.spec)).at(-1);
  if (stored === undefined) {
    await commentOnce(github, repo, number, `Someone edited the PM's last spec on #${number} after it was planned, and the PM has no copy to restore. The planner, QA and builder do not read an edited spec, so this issue waits. A human can remove ${LABELS.planned} and ${LABELS.scenarios} so the PM writes the spec again.`, `spec-edited:${edited?.id ?? 0}`, login);
    return "lost";
  }
  await commentOnce(github, repo, number, stored, `spec-restored:${edited?.id ?? 0}`, login);
  return "restored";
}

/**
 * PM の役割。人間の代わりに開発を回す常駐の会話で、vision と KPI を読んで次に作るものを決め、triage が整えた Issue と自分で立てた
 * Issue に spec を書き、WIP の上限の中で formica:ready を付けて、planner と QA と builder が自分の番に気づけるようにする。ほかの
 * 役割に命令はせず、コードは書かず、scenario も読まない。毎朝の計画と週の進捗は sleepUntil で待つ task が起こし、GitHub の動きは
 * 知らせとして届く。
 */
export function pmRole(deps: RoleDeps): RoleRuntime {
  return {
    role: "pm",
    async open(session, context: Context) {
      const identity = deps.identity;
      if (identity === undefined) throw new Error("PM needs its GitHub App");
      const fixed = deps.fixed;
      const Wake = withRetries(defineTask<Wakeup, WakeState, null>({
        name: "formica.pm-wakeup",
        version: 1,
        initial: () => ({ phase: "wait" }),
        phases: {
          wait: async (task, runtime, ctx) => {
            const schedule = deps.rules().schedule;
            const at = task.input.kind === "morning" ? nextHour(runtime.now(), schedule.pmMorningHourUtc) : nextWeekday(runtime.now(), schedule.progressWeekday, schedule.pmMorningHourUtc);
            await runtime.sleepUntil(at, { phase: "fire", at }, ctx);
          },
          fire: async (task, runtime, ctx) => {
            if (task.state.checkpoint.phase !== "fire") return;
            // Inner Loop が止まっている間は、朝の計画も週の進捗も頼まない。道具は停止スイッチで拒まれるので、頼んでも費用だけが掛かる。
            if (isStopped(deps.rules(), "inner")) return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            // Slack が無いか、許したチャンネルが無ければ、週の進捗は頼まない。頼むと PM は投稿先を探して断られ続け、人に聞きにくる
            // (riita10069/formica#16)。
            const channels = deps.rules().allowlist.channels;
            if (task.input.kind === "weekly" && (deps.slack === undefined || channels.length === 0)) {
              return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx));
            }
            const at = task.state.checkpoint.at;
            const root = await runtime.conversation(runtime.conversationId, ctx);
            await runtime.commit(async (tx) => {
              await root?.submit(tx, {
                type: "input",
                content:
                  task.input.kind === "morning"
                    ? "Morning planning: read the vision and KPIs, look at the open issues and pull requests, write specs for what comes next, and mark issues ready within the WIP limit."
                    : `Weekly progress: post a short summary of what was merged, what is in progress and what was given up with slack_post, purpose progress, to ${channels.join(" or ")}.`,
                requestId: `${task.input.kind}:${at}`,
              });
              return { status: "running", checkpoint: { phase: "wait" } };
            }, ctx);
          },
        },
        abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
      }), {
        // 毎日や毎週の task が投げても、その回だけを諦めて次の回を待つ。faulted で終わると、次の回が二度と来ない。
        giveUp: (_task, runtime, _error, ctx) => runtime.commit(() => ({ status: "running", checkpoint: { phase: "wait" } }), ctx),
        ...(deps.log === undefined ? {} : { log: deps.log }),
      });

      // PM が GitHub に書くのは、コメントとラベルと担当だけ。どれも信頼ポリシーの出力の決まりでも確かめる。
      const allowed = (repo: string) => {
        const rules = deps.rules();
        if (isStopped(rules, "inner")) return "The Inner Loop is stopped.";
        if (!rules.allowlist.repos.includes(repo)) return `${repo} is not on the allowlist.`;
        // formica 自身のリポジトリの Issue は製品の仕事にしない。builder は取らないので、spec を書いて ready にすると、進まない
        // まま見回りと予算を使い続ける。
        if (repo === deps.formicaRepo) return `${repo} is formica itself; its bugs go to formica's developers and the Harness Improvement Loop, not to the product roles.`;
        for (const action of ["github_comment", "github_label", "github_assign"] as const) {
          const refusal = outputRefusal(deps, "pm", action, repo);
          if (refusal !== undefined) return refusal;
        }
        return undefined;
      };

      /**
       * 書き戻す前に、書きかけの spec を確かめる。write_spec はコメントを書く前に本文を書きかけとして残し、書いたあとで写しに
       * する。その間で落ちたあとに最新の spec が書きかけと同じなら、それは PM が書いた spec なので、写しに上げて書き戻さない。
       * 上げずに書き戻すと、書きかけの spec から立った plan のあとに、一つ前の spec が書き込まれる。
       */
      const restoreSpec = async (repo: string, number: number, api: ToolExecutionApi, ctx: Context) => {
        const key = `${repo}#${number}`;
        const doc = await api.snapshot(PmDoc, ctx);
        const pending = doc?.pendingSpecs?.[key];
        if (pending !== undefined) {
          const latest = await latestMarked(identity.github, repo, number, identity.login, MARKS.spec);
          if (posted(latest, pending)) {
            await api.commit(async (tx) => {
              const d = await tx.doc(PmDoc);
              d.specBodies = { ...(d.specBodies ?? {}), [key]: pending };
              const { [key]: _, ...rest } = d.pendingSpecs ?? {};
              d.pendingSpecs = rest;
            }, ctx);
            return "intact" as const;
          }
        }
        return restoreSpecBody(identity.github, identity.login, repo, number, doc?.specBodies?.[key]);
      };

      const writeSpec = defineTool({
        name: "write_spec",
        // 途中で落ちたら、同じ呼び出しをそのまま流し直す。spec のコメントは一度きりの印で一つしか書かず、書いたあとなら
        // specToWrite が同じと答えて写しをそろえる。流し直さないと、コメントが載ったのに写しが前の spec のまま残り、見回りの
        // 書き戻しが plan のあとに前の spec を書き込む。
        replay: "safe",
        description:
          "Write the spec of an issue as a comment: why it matters (intent), user stories, functional requirements, success criteria, what is out of scope (nonGoals), the boundaries of the work (always, askFirst for changes that need a human Code Owner, askFirstPaths for the files of those changes written as CODEOWNERS paths, never), and the issues it depends on. Never acceptance scenarios. The issue must be triaged, or one you opened. If someone edited your last spec comment after the issue was planned, call write_spec for it again; it restores your last spec as you wrote it.",
        parameters: obj({
          repo: str(),
          number: int({ minimum: 1 }),
          // 題は一行に限る。改行を許すと、題に step や spec の節の見出しを詰められる。
          title: str({ minLength: 1, maxLength: 200, pattern: "^[^\\r\\n]+$" }),
          userStories: arr(str(), { minItems: 1 }),
          requirements: arr(str(), { minItems: 1 }),
          successCriteria: arr(str(), { minItems: 1 }),
          intent: opt(str({ maxLength: 2000 })),
          nonGoals: opt(arr(str())),
          boundaries: opt(obj({ always: opt(arr(str())), askFirst: opt(arr(str())), askFirstPaths: opt(arr(str({ pattern: ASK_FIRST_PATH.source }))), never: opt(arr(str())) })),
          dependsOn: opt(arr(int({ minimum: 1 }))),
        }),
        execute: async (args, api, ctx) => {
          const refusal = allowed(args.repo);
          if (refusal !== undefined) return { output: text(refusal), isError: true };
          const leak = leaksScenarios(args) ?? writesHeadings(args);
          if (leak !== undefined) return { output: text(leak), isError: true };
          // spec はコメントになり、ほかの役割が読む。formica の印を紛れ込ませて、改善待ちや push の合図を装わせない。
          if (carriesMark(args.title, ...specTexts(args))) return { output: text("A spec may not carry formica's marks."), isError: true };
          const issue = await identity.github.getIssue(args.repo, args.number);
          const labels = issue.labels.map((l) => l.name);
          if (issue.state !== "open" || issue.pull_request !== undefined) return { output: text(`#${args.number} is not an open issue.`), isError: true };
          // spec を書くのは、triage が受けた Issue か、PM が vision から立てた Issue だけ。信頼しない人の Issue の言葉で仕事を作らない。
          // 合図のラベルは triage の App が付けたものだけを数える。Issue に書き込める人なら誰でもラベルを付けられる。
          const triaged = labels.includes(LABELS.triaged) && (await signaledBy(identity.github, args.repo, args.number, LABELS.triaged, deps.colleagues?.triage));
          if (!triaged && issue.user?.login !== identity.login) return { output: text(`#${args.number} is not triaged by formica's triage.`), isError: true };
          // planner が plan を書いたあとは spec を変えない。plan と scenario が別の spec から作られてしまう。
          // planner が確かな plan を立てられないと戻した Issue は、足りない情報を足した spec に書き直せる。それ以外は、plan が
          // 立ったあとに spec を変えない。
          // 合図は planner の App が付けたものだけを数える。Issue に書き込める人なら誰でもラベルを付けられる。
          const clarifying = labels.includes(LABELS.lowConfidence) && (await signaledBy(identity.github, args.repo, args.number, LABELS.lowConfidence, deps.colleagues?.planner));
          // planner と QA の App が付けた合図だけで spec を固める。書き込める協力者がラベルを先に付けても、spec は固まらない。
          const planned = labels.includes(LABELS.planned) && (await signaledBy(identity.github, args.repo, args.number, LABELS.planned, deps.colleagues?.planner));
          const scenarios = labels.includes(LABELS.scenarios) && (await signaledBy(identity.github, args.repo, args.number, LABELS.scenarios, deps.colleagues?.qa));
          // 最後の spec を誰かが書き換えていれば、planner、QA、builder は spec が無いとして止まる。plan が立ったあとでも、PM が自分の
          // spec を書き直して戻せるようにする。書き換えた人が誰でも、GitHub にはその記録しか残らないので、PM は自分の会話にある spec
          // をそのまま書き直す。
          const body = [MARKS.spec, renderSpec(args.title, args), ...(args.dependsOn ?? []).map((n) => `Depends on #${n}`)].join("\n");
          const digest = createHash("sha256").update(body).digest("hex").slice(0, 16);
          // 戻せるのは、PM が最後に書いた spec と同じ中身だけ。書き換えられた spec は PM のモデルからも読めないので、会話から消えて
          // いれば別の中身を渡しうる。それを通すと、plan と scenario を作った spec と、最新の spec が食い違う。最後に書いた digest は
          // PM の durable な doc に残し、書き換えられるコメントの印には頼らない。
          const issueKeyOf = `${args.repo}#${args.number}`;
          // QA が scenario を書いたあとは、低い確信度の plan のあとでも spec を変えない。scenario は holdout に書いて書き換えられず、
          // scenarios の合図があると QA は書き直さないので、spec だけを変えると、builder は新しい spec で作り、judge は古い spec の
          // scenario で採点する。直すには人が scenario を見直して合図を外す。
          // ただし builder がまだ取っていない Issue なら、spec を書き直してよい。シナリオは spec の digest ごとの置き場に書くので、
          // 新しい spec には QA が新しい置き場に書き、judge は plan の元の spec の置き場を読む。書き直したら planned と scenarios の合図を
          // 外し、planner と QA に立て直させる。slidev-spot の #40 では、planner と builder が直しを求めた spec を PM が書き直せず、
          // 決めたことをコメントに残すしかなかった。
          const held = labels.includes(LABELS.held) && (await signaledBy(identity.github, args.repo, args.number, LABELS.held, deps.colleagues?.builder));
          const kept = (await api.snapshot(PmDoc, ctx))?.specBodies?.[issueKeyOf];
          // 書き換えられた spec の書き戻しは一度だけ流す。二度目は一度目が書き戻したあとの spec を見て、別の答えを返す。
          const restored = planned || scenarios ? await restoreSpec(args.repo, args.number, api, ctx) : undefined;
          let respec = false;
          if ((planned || scenarios) && !held && kept !== undefined && kept !== body && restored === "intact") {
            const open = await identity.github.listPullRequests(args.repo, `${args.repo.split("/")[0]!}:formica/issue-${args.number}`);
            if (open.length > 0) return { output: text(`#${args.number} has an open pull request; its spec cannot change while the judge reviews it.`), isError: true };
            respec = true;
          }
          if (!respec && clarifying && scenarios) {
            return { output: text(`QA already wrote the holdout scenarios of #${args.number} from its current spec, so the spec cannot change. Ask a person on the issue, or label it ${LABELS.gaveUp} with github_label and say why.`), isError: true };
          }
          if (!respec && !clarifying && (planned || scenarios)) {
            // plan が立ったあとに最後の spec を誰かが書き換えていれば、ほかの役割は spec が無いとして止まる。PM が最後に書いた本文を
            // doc から読み、そのまま書き戻す。モデルが渡した中身は使わない。書き換えられた spec はモデルからも読めず、会話から消えて
            // いれば同じ中身を渡せないからだ。本文が残っていなければ、止まった理由を Issue に書く。
            // 最後の spec を消されると、ほかの役割は一つ前の版を読む。doc に残した本文と違えば、消されたか書き換えられたとみなして戻す。
            // 流し直した write_spec が、もう載せて写しにした spec と同じなら、書けたと返す。誤りと返すと、モデルは書けなかったと思う。
            if (restored === "intact" && kept === body) return { output: text(`Wrote the spec of #${args.number}. Mark it ready with mark_ready when the WIP limit allows.`) };
            if (restored === "intact") return { output: text(`#${args.number} is held by the builder; its spec cannot change while it is built. Release it first if the spec must change.`), isError: true };
            if (restored === "lost") return { output: text(`#${args.number} waits for a human: your last spec was edited after it was planned and there is no copy to restore.`), isError: true };
            return { output: text(`Restored your last spec on #${args.number}, which someone had edited.`) };
          }
          // 固定層に lint/spec.rego があれば、載せる前に本文を確かめる。deny は書かずに返し、warn は書いたうえで知らせる。
          // 決まりが評価できなければ書かない。通すと、人間が置いた決まりが効いていないことに誰も気づかない。
          const linted = await lintSpec(identity.github, deps, args.repo, args.number, body, args.dependsOn ?? []).catch((error: unknown) => error as Error);
          if (linted instanceof Error) return { output: text(`The spec of #${args.number} was not written: the fixed layer's spec lint failed. A person must fix the policy. ${linted.message}`), isError: true };
          if (linted?.deny.length) return { output: text(`The spec of #${args.number} was not written; the fixed layer's spec lint refused it:\n${formatFindings(linted.deny)}${linted.warn.length > 0 ? `\nWarnings:\n${formatFindings(linted.warn)}` : ""}`), isError: true };
          const warned = linted?.warn.length ? `\nThe fixed layer's spec lint warns:\n${formatFindings(linted.warn)}` : "";
          const plan = specToWrite(await identity.github.issueComments(args.repo, args.number), identity.login, body);
          // 書き戻すための写しは、Issue に載った本文だけにする。載る前に写すと、コメントが失敗したときに一度も載っていない spec を
          // 見回りが plan のあとに書き戻し、plan と scenario が別の spec から立つ。コメントを書いた直後に落ちてやり直したときは、
          // specToWrite が同じと答えるので、そこで写しをそろえる。
          const keep = () =>
            api.commit(async (tx) => {
              const doc = await tx.doc(PmDoc);
              doc.specBodies = { ...(doc.specBodies ?? {}), [issueKeyOf]: body };
              const { [issueKeyOf]: _, ...rest } = doc.pendingSpecs ?? {};
              doc.pendingSpecs = rest;
            }, ctx);
          if (plan.kind === "same") {
            await keep();
            // 同じ spec でも、低い確信度の plan のあとに書いたものなら、前の書き直しが合図を外す前に止まっただけ。合図を外して進める。
            if (clarifying && deps.colleagues?.planner !== undefined && !(await waitsForBetterSpec(identity.github, args.repo, args.number, deps.colleagues.planner, identity.login))) {
              await identity.github.removeLabel(args.repo, args.number, LABELS.lowConfidence);
              return { output: text(`Wrote the spec of #${args.number}. Mark it ready with mark_ready when the WIP limit allows.`) };
            }
            if (clarifying) return { output: text(`The spec of #${args.number} is the same as the last one; fill the gaps the planner listed before writing it again.`), isError: true };
            return { output: text(`#${args.number} already has this spec.`) };
          }
          // 載せる前に書きかけとして残す。載せたあとで写しにする前に落ち、流し直しより先に plan が立っても、見回りと流し直しの
          // 書き戻しは、最新の spec が書きかけと同じならそれを写しに上げ、一つ前の spec を書き戻さない。
          await api.commit(async (tx) => {
            const doc = await tx.doc(PmDoc);
            doc.pendingSpecs = { ...(doc.pendingSpecs ?? {}), [issueKeyOf]: body };
          }, ctx);
          await commentOnce(identity.github, args.repo, args.number, body, `spec:${digest}:after-${plan.after}`, identity.login);
          await keep();
          // 新しい spec を書いたら合図を外し、planner に立て直させる。
          if (clarifying) await identity.github.removeLabel(args.repo, args.number, LABELS.lowConfidence);
          // 計画もシナリオもある Issue の spec を書き直したら、両方の合図を外す。planner は新しい spec から計画を、QA は新しい digest
          // の置き場にシナリオを書き直す。外さないと、builder が古い計画で作り始める。
          if (respec) {
            if (planned) await identity.github.removeLabel(args.repo, args.number, LABELS.planned);
            if (scenarios) await identity.github.removeLabel(args.repo, args.number, LABELS.scenarios);
            return { output: text(`Rewrote the spec of #${args.number}. The planner plans it and QA writes its scenarios again from this spec.${warned}`) };
          }
          return { output: text(`Wrote the spec of #${args.number}. Mark it ready with mark_ready when the WIP limit allows.${warned}`) };
        },
      });

      const unmarkReady = defineTool({
        name: "unmark_ready",
        description: "Take formica:ready off an issue that should stop holding a WIP slot: one whose question to a person has gone unanswered, or that you want to hold back. Its spec stays; mark it ready again later.",
        parameters: obj({ repo: str(), number: int({ minimum: 1 }) }),
        execute: async (args) => {
          const refusal = allowed(args.repo);
          if (refusal !== undefined) return { output: text(refusal), isError: true };
          const taken = await takeOutOfReady(identity.github, args.repo, args.number, deps.colleagues?.builder);
          if (taken === "held") return { output: text(`The builder holds #${args.number}; take it off with check_progress first if its work has stopped.`), isError: true };
          return { output: text(taken === "taken" ? `Took #${args.number} out of ready; it no longer holds a WIP slot.` : `#${args.number} is not ready.`) };
        },
      });

      const markReady = defineTool({
        name: "mark_ready",
        description: "Label an issue that has your spec formica:ready, so the planner, QA and the builder pick it up. Refused beyond the WIP limit.",
        parameters: obj({ repo: str(), number: int({ minimum: 1 }) }),
        execute: async (args) => {
          const refusal = allowed(args.repo);
          if (refusal !== undefined) return { output: text(refusal), isError: true };
          if ((await latestMarked(identity.github, args.repo, args.number, identity.login, MARKS.spec)) === undefined) return { output: text(`#${args.number} has no spec of yours.`), isError: true };
          // write_spec と同じく、triage の App が受けた Issue か、PM が立てた Issue だけを ready にする。
          const target = await identity.github.getIssue(args.repo, args.number);
          const triaged = target.labels.some((l) => l.name === LABELS.triaged) && (await signaledBy(identity.github, args.repo, args.number, LABELS.triaged, deps.colleagues?.triage));
          if (!triaged && target.user?.login !== identity.login) return { output: text(`#${args.number} is not triaged by formica's triage.`), isError: true };
          // WIP は製品の仕事の数。formica 自身のリポジトリの Issue は builder が取らないので数えない。
          const products = deps.rules().allowlist.repos.filter((r) => r !== deps.formicaRepo);
          // 緊急の Issue は WIP の上限を越えても ready にする。
          const trusted = (login: string) => deps.policy().isTrusted({ kind: "person", github: login });
          const over = (await isUrgent(identity.github, args.repo, target, deps.colleagues?.triage, trusted)) ? undefined : await overWip(identity.github, products, deps.rules().wip.maxRunningTasks, args.repo, args.number, identity.login, trusted, deps.colleagues?.triage);
          if (over !== undefined) return { output: text(over), isError: true };
          await signal(identity.github, args.repo, args.number, LABELS.ready, identity.login);
          return { output: text(`Marked #${args.number} ready.`) };
        },
      });

      // 裁きをコメントで書くだけでは、merge は止まらない。builder の PR の今の head に印を付けて直しを頼み、builder は
      // revise_pull_request でそれを受け、judge はその head を approve しない。slidev-spot の #86 は、PM の裁きの九分後に、judge が
      // その前に始めた採点の approve で merge された。
      const requestPrChanges = defineTool({
        name: "request_pr_changes",
        description: "Ask for changes on the current head of one of the builder's open pull requests, when a ruling of yours has to be in before it merges. The builder revises the pull request with them, and the judge does not approve that head. A plain comment does not stop the merge.",
        parameters: obj({ repo: str(), number: int({ minimum: 1 }), changes: str({ minLength: 1, maxLength: 4000 }) }),
        execute: async (args) => {
          const refusal = allowed(args.repo);
          if (refusal !== undefined) return { output: text(refusal), isError: true };
          if (carriesMark(args.changes)) return { output: text("The changes may not carry formica's marks."), isError: true };
          const pr = await identity.github.getPullRequest(args.repo, args.number);
          if (pr.state !== "open" || pr.user?.login !== deps.colleagues?.builder || issueOfBranch(pr.head.ref) === undefined) return { output: text(`#${args.number} is not an open pull request of the builder.`), isError: true };
          await commentOnce(identity.github, args.repo, args.number, `${MARKS.pmChanges}\nOn ${pr.head.sha}.\n\n${args.changes}`, `pm-changes:${pr.head.sha}:${createHash("sha256").update(args.changes).digest("hex").slice(0, 16)}`, identity.login);
          return { output: text(`Asked for changes on #${args.number} at ${pr.head.sha.slice(0, 12)}; the builder revises it and the judge does not approve that head.`) };
        },
      });

      const { waitForHarness, resume, retryGaveUp } = harnessWaitTools(deps, identity, allowed);
      const { waitForHuman, stopWaiting } = humanWaitTools(deps, allowed);

      const checkProgress = defineTool({
        name: "check_progress",
        description: `Look at an issue the builder holds. If its pull request has not moved for a long while since you first looked (at least ${STALE_HOURS} hours, longer when the builder may still be working through its plan), take the builder off it and say why, so the work can be split or tried again.`,
        parameters: obj({ repo: str(), number: int({ minimum: 1 }) }),
        execute: async (args, api, ctx) => {
          const refusal = allowed(args.repo);
          if (refusal !== undefined) return { output: text(refusal), isError: true };
          const key = `${args.repo}#${args.number}`;
          const builder = deps.colleagues?.builder;
          // builder が持つ Issue の spec が消されるか書き換えられていれば、見回りのたびに書き戻す。モデルは消されたコメントを
          // 見られないので、気づくのを任せない。
          if ((await api.snapshot(PmDoc, ctx))?.specBodies?.[key] !== undefined) await restoreSpec(args.repo, args.number, api, ctx);
          const issue = await identity.github.getIssue(args.repo, args.number);
          const held = issue.state === "open" && (await heldByBuilder(identity.github, args.repo, args.number, issue.labels.map((l) => l.name), builder));
          const owner = args.repo.split("/")[0]!;
          // builder の App が出した PR だけを見る。同じ branch から協力者が開いた PR の head は builder の進みではない。
          const pr = held ? (await identity.github.listPullRequests(args.repo, `${owner}:formica/issue-${args.number}`)).find((p) => p.user?.login === builder) : undefined;
          // 進みとして数えるのは、builder が push の印を残した head だけ。印は judge に採点を頼むので、印を付けた push は judge の
          // 講評の回数の上限で止まる。印の無い push を進みに数えると、builder のコードが採点を頼まずに push し続けて、担当を外されずに
          // 予算を使い続けられる。印が head と合わない間は、決まった一つの値にする。印の本文や PR の番号を鍵に入れると、builder が
          // head と合わない印を書き足すか PR を開き直すたびに、進んだと数えてしまう。
          const head = !held ? "" : pr === undefined ? "none" : (await pushedByBuilder(identity.github, args.repo, pr.number, builder, pr.head.sha)) ? pr.head.sha : "unmarked";
          // judge が人に回した PR と、講評の回数の上限で止めた PR は、head が動かなくても builder の作業が止まったのではない。外すと
          // builder が取り直し、人が見ている head を作り直した commit で上書きするか、上限のまま予算を使い切るまで作り直す。
          const waiting = pr === undefined ? undefined : await judgeHolds(identity.github, args.repo, pr.number, pr.head.sha, deps.colleagues?.judge, (login) => exposureOfAuthor(deps.policy(), login, Object.values(deps.colleagues ?? {}).filter((l): l is string => typeof l === "string")) !== "hidden");
          const now = api.now();
          const note = (watched: { at: number; head: string; waiting?: boolean } | undefined) =>
            api.commit(async (tx) => {
              const doc = await tx.doc(PmDoc);
              const watch = { ...(doc.watch ?? {}) };
              if (watched !== undefined) watch[key] = watched;
              else delete watch[key];
              doc.watch = watch;
            }, ctx);
          // 待っている間は、待っている印を付けて覚える。印が無いと、人が答えたあとの見回りで、待った時間を builder が止まった時間と
          // して数え、直し始めた builder を外す。
          if (waiting !== undefined) await note({ at: now, head, waiting: true });
          if (waiting === "human") return { output: text(`${key} waits for a human Code Owner on its pull request; leave the builder on it.`) };
          if (waiting === "limit") return { output: text(`${key} reached the judge's review limit; label it ${LABELS.gaveUp} with github_label and say why, or split it.`) };
          const seen = (await api.snapshot(PmDoc, ctx))?.watch?.[key];
          const staleMs = staleAfterMs(deps.rules());
          const moved = progressOf(held, seen, head, now, staleMs);
          if (moved === "note") {
            await note(held ? { at: now, head } : undefined);
            return { output: text(held ? `Noted the state of ${key}; look again later.` : `${key} is not held by the builder.`) };
          }
          if (moved === "fresh" || seen === undefined || builder === undefined) return { output: text(`${key} last moved ${(((now - (seen?.at ?? now)) / 3_600_000)).toFixed(1)} hours ago.`) };
          // 持つ印を外すと、役割の外の worker がその Issue の builder の作業を止める。
          await identity.github.releaseIssue(args.repo, args.number, LABELS.held);
          await commentOnce(identity.github, args.repo, args.number, `The builder's work on this issue did not move for ${Math.round(staleMs / 3_600_000)} hours, so the PM took the builder off it. Split it or label it ready again.`, `stale:${key}:${seen.at}`, identity.login);
          await note(undefined);
          return { output: text(`Took the builder off ${key}.`) };
        },
      });

      const slackPost = defineTool({
        name: "slack_post",
        description: `Post to an allowlisted Slack channel (${deps.rules().allowlist.channels.join(", ") || "none is allowlisted, so every post is refused"}): the weekly progress, a reply in a thread you started, or a new thread to consult people.`,
        parameters: obj({ channel: str(), text: str({ minLength: 1, maxLength: 4000 }), purpose: oneOf(["progress", "reply", "consultation"] as const), threadTs: opt(str()) }),
        execute: async (args, api, ctx) => {
          const record = (await api.snapshot(SlackDoc, ctx)) ?? { threads: [], lastProgressAt: 0 };
          const facts = slackPostFacts(record, args, api.now());
          if (typeof facts === "string") return { output: text(facts), isError: true };
          const decision = deps.policy().authorizeOutput({ role: "pm", action: "slack_post", channel: args.channel, ...facts });
          if (!decision.allowed) return { output: text("The trust policy does not allow that post."), isError: true };
          if (deps.slack === undefined) return { output: text("Slack is not configured"), isError: true };
          const posted = await deps.slack.postMessage({ channel: args.channel, text: args.text, ...(args.threadTs === undefined ? {} : { thread_ts: args.threadTs }) });
          await api.commit(async (tx) => {
            const doc = await tx.doc(SlackDoc);
            // 新しく立てたスレッドは、formica が関わったスレッドとして覚え、あとの返信を許す。
            if (args.threadTs === undefined) doc.threads = [...doc.threads, `${args.channel}:${posted.ts}`].slice(-500);
            if (facts.weeklyProgress) doc.lastProgressAt = api.now();
          }, ctx);
          return { output: text("Posted.") };
        },
      });

      const recentSignals = defineTool({
        name: "recent_signals",
        description: "Count Sentry errors, alarms and reactions to formica's work in the last hours, grouped by source, type and incident. Returns counts only, never text.",
        parameters: obj({ hours: int({ minimum: 1, maximum: 24 * 14 }) }),
        execute: async (args) => {
          if (deps.events === undefined) return { output: text("No event store is connected."), isError: true };
          const since = new Date((deps.now ?? Date.now)() - args.hours * 60 * 60 * 1000).toISOString();
          return { output: text(summarizeSignals(await deps.events.since(since, 1000))) };
        },
      });

      const vision = textOf(await fixed?.get("vision.md")) ?? "";
      const constitution = textOf(await fixed?.get("constitution.md")) ?? "";
      const kpis = deps.rules().kpi.map((k) => `- ${k.name}: target ${k.target} ${k.unit}`).join("\n");
      const patrol = createPatrol({
        role: "pm",
        loop: "inner",
        rules: deps.rules,
        prompt: "Patrol: look at the triaged issues without a spec, the ready issues, the open pull requests and the blocked issues of the allowlisted repositories, call check_progress on every issue the builder holds, and do what is yours to do. If someone edited your last spec comment on an issue, call write_spec for it; after planning it restores your last spec as you wrote it, and the other roles do not read an edited spec.",
        ...(deps.log === undefined ? {} : { log: deps.log }),
      });
      const opened = await openRole(
        session,
        deps,
        {
          role: "pm",
          loop: "inner",
          defaultMode: "light",
          tasks: [Wake],
          extensions: [
            githubExtension(deps, "pm", ["comment", "label", "open_issue"]),
            defineExtension({ name: "formica.pm", tools: [writeSpec, markReady, unmarkReady, requestPrChanges, waitForHarness, resume, retryGaveUp, waitForHuman, stopWaiting, checkProgress, slackPost, recentSignals] }),
            defineExtension({
              name: "formica.pm-context",
              // 固定層の vision と constitution と KPI を読む。書き換える道具は持たない。
              sections: [section("vision", () => `# Vision\n${vision}\n\n# Constitution\n${constitution}\n\n# KPIs\n${kpis}`)],
            }),
            patrol.extension,
            createContextExtension({ contextWindow: deps.contextWindow ?? 200_000 }),
          ],
          maxTurns: 40,
        },
        context,
      );
      // 毎朝の計画と週に一度の進捗を起こす task を、一つずつ用意する。
      await opened.harness.commit(async (tx) => {
        const doc = await tx.doc(PmDoc);
        for (const kind of ["morning", "weekly"] as const) {
          if (doc[kind] !== 0) continue;
          doc[kind] = await tx.createTask(Wake, { kind }, { ownership: { kind: "conversation" }, conversationId: opened.root.id, background: true });
        }
      }, context);
      await patrol.start(opened.harness, opened.root.id, context);
      return asSession(opened);
    },
  };
}

/**
 * spec の本文を固定層の lint/spec.rego で確かめる。本文は Issue に載るコメントそのものなので、決まりが指す行はコメントの行と
 * そろう。名指した Issue があるかは GitHub に聞いて input に入れ、Rego からは外を呼ばせない。lint/spec.rego が無ければ undefined。
 */
export async function lintSpec(github: Pick<GitHubClient, "getIssue">, deps: Pick<RoleDeps, "fixed" | "rules">, repo: string, number: number, body: string, dependsOn: readonly number[]) {
  const budget = deps.rules().budgets.task;
  return evaluateLint(deps.fixed, "spec", {
    repo,
    issue: number,
    text: body,
    blocks: parseMarkdown(body),
    dependsOn: [...dependsOn],
    references: await Promise.all(
      referencedIssues(body)
        .slice(0, 30)
        .map(async (n) => {
          try {
            await github.getIssue(repo, n);
            return { number: n, exists: true };
          } catch (error) {
            // 無い Issue だけを無いとする。ほかの失敗は投げ、spec を書かない。
            if (error instanceof GitHubError && (error.status === 404 || error.status === 410)) return { number: n, exists: false };
            throw error;
          }
        }),
    ),
    budget: { maxBuilderRuns: budget.maxBuilderRuns, maxCostUsd: budget.maxCostUsd },
  });
}
