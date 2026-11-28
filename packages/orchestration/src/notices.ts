/**
 * 期限と定期実行の workflow が役割の session に書く知らせ。workflow が運ぶのは知らせの種類と値だけで、文は formica のコードが
 * ここで決める。Temporal の namespace の writer なら誰でも workflow を始められるので、文を運ばせると、運用者の token や役割の
 * コードが任意の文を役割の会話に入れられる。tenets は人間がエージェントの context に直接書き込む経路を作らない。
 */
export type Notice =
  | { readonly kind: "scheduled"; readonly task: string }
  | { readonly kind: "unanswered"; readonly repo: string; readonly number: number; readonly hours: number };

/** 定期実行で頼める仕事の種類と、その依頼の文。Agent の schedules は種類だけを選ぶ。 */
export const SCHEDULED_TASKS: Readonly<Record<string, string>> = {
  patrol: "Patrol now, as you do on your regular patrol: look over the work your role watches and act on what needs you.",
};

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/**
 * 知らせの文。種類が分からないか値の形が違えば undefined を返し、呼び手は書かない。unanswered の repo は固定層の allowlist に
 * あるものだけを受ける。形だけを確かめると、repo の欄に単語をつないだ指示を書けてしまう。
 */
export function noticeText(notice: Notice | undefined, repos: readonly string[] = []): string | undefined {
  if (notice === undefined || typeof notice !== "object") return undefined;
  if (notice.kind === "scheduled") return Object.hasOwn(SCHEDULED_TASKS, notice.task) ? SCHEDULED_TASKS[notice.task] : undefined;
  if (notice.kind === "unanswered") {
    if (typeof notice.repo !== "string" || !REPO.test(notice.repo) || !repos.includes(notice.repo) || !Number.isInteger(notice.number) || notice.number < 1 || !Number.isInteger(notice.hours) || notice.hours < 1 || notice.hours > 336) return undefined;
    return `No trusted person has answered your question on ${notice.repo}#${notice.number} within ${notice.hours} hours. Read the issue again. If someone answered, act on it. If not, ask again on Slack, or take the issue out of ready with unmark_ready so it does not keep holding a WIP slot.`;
  }
  return undefined;
}
