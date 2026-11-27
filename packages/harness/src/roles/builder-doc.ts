import { defineDoc } from "@earendil-works/pi-durable";
import { type ObjectStore, textOf } from "@formica/core";

/**
 * builder が受け持つ Issue と、その Issue に使った回数とお金。上限は、同じ試みの作業を合わせて数える。人が PR を閉じ、改善された
 * harness でやり直す Issue は新しい試みになり、attempt が増え、since から後の task だけを数える。Outer と Meta が読むので、
 * Meta が自動で merge できる builder.ts の外に置く。builder.ts をほかの process が読み込むと、builder のコードがそこでも動いてしまう。
 */
export const BuilderDoc = defineDoc<{ current?: { key: string; task: number }; issues: Record<string, { builds: number; tasks: number[]; attempt?: number; since?: number }> }>({
  kind: "formica.builder",
  version: 1,
  scope: "session",
  initial: () => ({ issues: {} }),
  checkpointWhen: () => false,
});

export type IssueRecord = { builds: number; tasks: number[]; attempt?: number; since?: number };

/** 記録に残す task の数。古い task から落とし、数え始めの位置も落とした分だけずらす。 */
export const KEPT_TASKS = 20;

/** 今の試みの記録。試みの番号が前と違えば、回数を零にし、それより前の task は予算に数えない。 */
export function attemptRecord(previous: IssueRecord | undefined, attempt: number): IssueRecord {
  const record = previous ?? { builds: 0, tasks: [] };
  // 試みの番号は下げない。番号は PM の待ちのコメントの数で決まり、書き込める人がそのコメントを書き換えると数が減る。下げると
  // 予算を数え直す新しい記録になり、使い切った Issue の予算が戻ってしまう。
  if (attempt <= (record.attempt ?? 0)) return record;
  return { builds: 0, tasks: record.tasks, attempt, since: record.tasks.length };
}

/** 予算に数える task。今の試みのものだけ。 */
export const budgetedTasks = (record: IssueRecord): number[] => record.tasks.slice(record.since ?? 0);

/** 新しい作業の task を足した記録。回数は始めるたびに plan の件数だけ見込んで足す。 */
export function withTask(record: IssueRecord, task: number, items: number, attempt: number): IssueRecord {
  const tasks = [...record.tasks, task];
  const dropped = Math.max(0, tasks.length - KEPT_TASKS);
  return { builds: record.builds + items, tasks: tasks.slice(dropped), attempt: Math.max(attempt, record.attempt ?? 0), since: Math.max(0, (record.since ?? 0) - dropped) };
}

/**
 * 作業の task が実際に回した run の数を残す置き場。builder の Pod の IAM が書ける bases/builder/ の下で、bundles/ の lifecycle の外に
 * 置く。bundles/ の下は 30 日で消え、人の Code Owner を待つ間に一つの試みが 30 日を越えると、回した数が 0 に戻る。Issue ごとに
 * 分けるので、PM は builder の記録を Issue の prefix から一覧して進み具合を読める。PM も読むので、builder.ts の外に置く。GitHub の owner は . で始まれないので、土台の
 * bundle の置き場と重ならない。
 */
export const runsPrefix = (repo: string, number: number) => `bases/builder/.runs/${repo}/${number}/`;
export const runsKey = (session: string, repo: string, number: number, task: number) => `${runsPrefix(repo, number)}${session}-${task}.json`;

/**
 * 回した run の数を読む。無ければ undefined を返す。builder は ListBucket を持たないので、S3 は無い object を AccessDenied で返す。
 * それ以外の誤りは投げ、読めない数を 0 として数えて上限を越えて始めることはしない。
 */
export async function readRuns(objects: ObjectStore, key: string): Promise<number | undefined> {
  try {
    const body = textOf(await objects.get(key));
    return body === undefined ? undefined : Number(body);
  } catch (error) {
    if ((error as { name?: string }).name === "AccessDenied" || (error as { name?: string }).name === "NoSuchKey") return undefined;
    throw error;
  }
}

/**
 * その Issue で builder が回した run の数の合計。PM が作業の進み具合を読むのに使う。builder は plan の全件が通るまで push しないので、
 * PR の head だけを見ると、長い plan の作業を最初の push の前に止まったとみなす。run は頼むたびに数が増えるので、動いている作業は
 * 机の期限のうちに必ず数が動く。
 */
export async function runsOnIssue(objects: ObjectStore, repo: string, number: number): Promise<number> {
  let total = 0;
  for (const key of await objects.list(runsPrefix(repo, number))) total += (await readRuns(objects, key)) ?? 0;
  return total;
}
