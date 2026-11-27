import type { FormicaEvent, Role } from "@formica/core";
import type { ColleagueRole } from "./colleague.ts";
import { LABELS } from "./extensions/github.ts";

/** 役割の GitHub App の login。どの役割の発言かを見分ける。 */
export type RoleLogins = Readonly<Partial<Record<Role, string>>>;

/** イベントの送り手の GitHub の login。人と App のどちらでも返す。 */
export function githubLogin(event: FormicaEvent): string | undefined {
  const actor = event.actor;
  if (actor.kind === "person") return actor.github;
  return actor.kind === "system" && actor.name === "github" ? actor.login : undefined;
}

/** 送り手が formica のどの役割か。役割の App でなければ undefined。 */
export function roleOfLogin(logins: RoleLogins, login: string | undefined): Role | undefined {
  if (login === undefined) return undefined;
  return (Object.entries(logins) as [Role, string | undefined][]).find(([, l]) => l === login)?.[0];
}

/**
 * GitHub のイベントを、どの役割に知らせるか。人間が通知の設定で、自分の担当と自分の PR と自分が頼まれたレビューだけを受ける
 * のと同じく、役割ごとに受ける動きを決める。どの役割も自分の発言は受けない。知らせは合図にすぎず、何をするかは役割が GitHub
 * を読み直して決める。知らせが落ちても、見回りで拾い直す。
 */
export function noticeRoles(event: FormicaEvent, logins: RoleLogins, ciApps: readonly string[], trusted: (actor: FormicaEvent["actor"]) => boolean = () => false): ColleagueRole[] {
  if (event.source !== "github") return [];
  const { type, refs } = event;
  const label = event.labels?.[0]?.name;
  const byBuilder = refs.author !== undefined && refs.author === logins.builder;
  const out = new Set<ColleagueRole>();
  if (type === "github.issues.opened" || type === "github.issues.reopened") out.add("triage");
  if (type === "github.issues.labeled") {
    const labeler = event.labels?.[0]?.by;
    if (label === LABELS.triaged) out.add("pm");
    // 低い確信度の合図は、planner の App が付けたときだけ PM を起こす。
    const labelerLogin = labeler === undefined ? undefined : labeler.kind === "person" ? labeler.github : labeler.kind === "system" && labeler.name === "github" ? labeler.login : undefined;
    if (label === LABELS.lowConfidence && labelerLogin !== undefined && labelerLogin === logins.planner) out.add("pm");
    if (label === LABELS.ready) out.add("planner");
    // QA は、planner が spec から確かな plan を立てたあとに scenario を書く。
    if (label === LABELS.planned) out.add("qa");
    if (label === LABELS.planned || label === LABELS.scenarios) out.add("builder");
    // 止める合図は、PM の App が付けたときだけ builder に手を引かせる。ほかの人が付けても builder も PM も合図に数えない。
    if ((label === LABELS.blocked || label === LABELS.gaveUp) && labelerLogin !== undefined && labelerLogin === logins.pm) out.add("builder");
    // 信頼する人が formica のものではないラベルを付けたら、triage に知らせる。trust.md のとおり、信頼しない人の Issue も、信頼する人が
    // ラベルを付けた時点で受けられる。
    if (label !== undefined && !label.startsWith("formica:") && labeler !== undefined && trusted(labeler)) out.add("triage");
  }
  // 閉じた Issue は、PM が進み具合に数え、triage が報告をくれたスレッドに返し、builder が手を引く。
  // PM が spec を直して低い確信度の合図を外したら、planner が立て直す。
  if (type === "github.issues.unlabeled" && label === LABELS.lowConfidence) out.add("planner");
  if (type === "github.issues.closed") for (const role of ["pm", "triage", "builder"] as const) out.add(role);
  // Issue のコメントは PM が読む。人間が spec に口を出したり、改善の知らせが来たりするのは Issue のコメントだから。
  if (type === "github.issue_comment.created") out.add("pm");
  // PM が spec を書き直すか書き戻したら、planner が plan の元の spec と食い違っていないかを見る。食い違えば make_plan が立て直す。
  if (type === "github.issue_comment.created" && githubLogin(event) === logins.pm) out.add("planner");
  if ((type === "github.pr_comment.created" || type.startsWith("github.pull_request_review.")) && byBuilder) out.add("builder");
  // judge は、builder が自分の PR に印のコメントを書いたら見る。GitHub はレビューの依頼先に App の bot を受けないので、
  // review_requested では頼めない。builder の App のコメントだけを数え、ほかの人のコメントでは judge を起こさない。
  if (type === "github.pr_comment.created" && byBuilder && githubLogin(event) === logins.builder) out.add("judge");
  // 新しい commit が積まれたら、judge はもう一度見る。
  if (type === "github.pull_request.synchronize" && byBuilder) out.add("judge");
  if (type === "github.pull_request.merged" || type === "github.pull_request.closed" || type === "github.pull_request.reverted") {
    out.add("pm");
    if (byBuilder) out.add("builder");
    // 直さずに閉じた PR と revert は、QA が回帰の scenario にする。
    if (type !== "github.pull_request.merged") out.add("qa");
  }
  // CI の結果は、固定層が CI と決めた App のものだけを、formica/ の branch の持ち主の builder に知らせる。
  if (type.startsWith("github.check_suite.") && refs.branch?.startsWith("formica/") === true && typeof refs.ciApp === "string" && ciApps.includes(refs.ciApp)) out.add("builder");
  const self = roleOfLogin(logins, githubLogin(event));
  // builder は PR も Issue も自分では閉じない。GitHub の auto-merge は、merge と、それで閉じた Issue を auto-merge を有効にした
  // builder の App の名で送ることがあるので、閉じた知らせは自分の書き込みとして外さない。外すと builder は merge を知らず、
  // 手放すのが見回りまで遅れる。
  const closedByMerge = type === "github.pull_request.merged" || type === "github.pull_request.closed" || type === "github.issues.closed";
  if (self !== undefined && !(self === "builder" && closedByMerge)) out.delete(self as ColleagueRole);
  return [...out];
}

/**
 * 知らせの文。本文は載せず、種類と場所と送り手だけを書く。本文は役割が github_read で、信頼ポリシーを通して読む。
 * イベントの ID を載せるので、役割の道具は、誰が何をしたかをイベントの記録から確かめられる。
 */
export function noticeText(event: FormicaEvent): string {
  const { refs } = event;
  const where = refs.pullRequest !== undefined ? `pull request #${refs.pullRequest}` : refs.issue !== undefined ? `issue #${refs.issue}` : `commit ${refs.commit ?? "?"}`;
  // ラベルの名前は書き込める人なら誰でも作れるので、github_read の一覧と同じく、formica の合図のラベルだけを名前で渡す。
  const name = event.labels?.[0]?.name;
  const label = name === undefined ? undefined : (Object.values(LABELS) as string[]).includes(name) ? name : "a label that is not one of formica's signals";
  const by = githubLogin(event) ?? "someone";
  return [
    `GitHub notification ${event.id}: ${event.type} on ${where} in ${refs.repo ?? "?"} by ${by}${label === undefined ? "" : ` (label ${label})`}.`,
    "Read the issue or pull request with github_read and decide whether it is your turn to act.",
  ].join("\n");
}
