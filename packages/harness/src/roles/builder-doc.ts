import { defineDoc } from "@earendil-works/pi-durable";
import { type ObjectStore, textOf } from "@formica/core";

/**
 * builder が受け持つ Issue と、その Issue に使った回数とお金。上限は、同じ試みの作業を合わせて数える。人が PR を閉じ、改善された
 * harness でやり直す Issue は新しい試みになり、attempt が増え、since から後の task だけを数える。Outer と Meta が読むので、
 * Meta が自動で merge できる builder.ts の外に置く。builder.ts をほかの process が読み込むと、builder のコードがそこでも動いてしまう。
 */
// running は、受け持っている Issue ごとの作業の task。固定層の wip.maxRunningTasks の数まで並べて進める。current は並べる前の記録。
// claims は、formica:held が付いていないのを確かめて付けに行った Issue と、その時刻。付けてから作業の task を作るまでに道具が
// 途切れると issues に記録が残らず、自分の印を別の builder のものとみなして取り直せなくなる。slidev-spot の #63 は、deploy で
// 途切れた start_issue のあと held のまま止まった。作業の task を作るか手放せば消すので、残るのは途切れた取りかけだけ。
// claimed は d2d565d の版の記録。付ける前に確かめずに残し、消さなかったので、同じ App の別の builder の Pod が持つ Issue まで
// 自分の印とみなしうる。読まずに消す。
export const BuilderDoc = defineDoc<{
  current?: { key: string; task: number };
  running?: Record<string, number>;
  claimed?: string[];
  claims?: Record<string, number>;
  issues: Record<string, { builds: number; tasks: number[]; attempt?: number; since?: number }>;
}>({
  kind: "formica.builder",
  version: 1,
  scope: "session",
  initial: () => ({ issues: {} }),
  checkpointWhen: () => false,
});

/**
 * 取りかけを自分の印とみなす長さ。途切れた取りかけは次の見回りで取り直すので、15 分の見回りの数回分あれば足りる。PM は誰も
 * 進めない held を 24 時間で外し、そのあと同じ App の別の Pod が付けた印を、古い取りかけで横から取らない。
 */
export const CLAIM_MS = 60 * 60_000;

/** 覚えておく取りかけの数。作業を始めるか手放せば消えるので、ふつうは WIP の上限より少ない。 */
export const KEPT_CLAIMS = 50;

type Claims = { claimed?: string[]; claims?: Record<string, number> };

/** 期限の内の取りかけの Issue。古い順。 */
export function liveClaims(doc: Readonly<Claims> | undefined, now: number): string[] {
  return Object.entries(doc?.claims ?? {})
    .filter(([, at]) => now - at < CLAIM_MS)
    .sort((a, b) => a[1] - b[1])
    .map(([key]) => key);
}

/** 取りかけを残す。期限を過ぎたものと d2d565d の版の記録を消し、数の上限を越えたら古いものから落とす。 */
export function recordClaim(doc: Claims, key: string, now: number): void {
  const kept = liveClaims(doc, now).filter((k) => k !== key).slice(-(KEPT_CLAIMS - 1));
  doc.claims = Object.fromEntries([...kept.map((k) => [k, doc.claims![k]!] as const), [key, now] as const]);
  delete doc.claimed;
}

/**
 * 見回りの頼みに足す、途切れた取りかけの一言。見回りの頼みは formica:held の付いた Issue を飛ばさせるので、言わないと、自分が
 * 付けた印の Issue を誰も取り直さず、PM が 24 時間で外すまで止まる。無ければ undefined。
 */
export function claimsNote(doc: Readonly<Claims> | undefined, now: number): string | undefined {
  const keys = liveClaims(doc, now);
  if (keys.length === 0) return undefined;
  return `start_issue was cut off after it marked these issues formica:held and before their work started: ${keys.join(", ")}. Call start_issue on each of them first, even though they carry formica:held: it takes them again as yours.`;
}

/** 取りかけを消す。作業の task を作ったか、取れなかったか、手放したとき。 */
export function dropClaim(doc: Claims, key: string): void {
  if (doc.claims !== undefined && key in doc.claims) {
    const { [key]: _dropped, ...rest } = doc.claims;
    doc.claims = rest;
  }
  delete doc.claimed;
}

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
 * 分ける。GitHub の owner は . で始まれないので、土台の
 * bundle の置き場と重ならない。
 */
export const runsPrefix = (repo: string, number: number) => `bases/builder/.runs/${repo}/${number}/`;
export const runsKey = (session: string, repo: string, number: number, task: number) => `${runsPrefix(repo, number)}${session}-${task}.json`;
/** 80c5eb0 より前の置き場。移す前に始めた試みの回した数を数え漏らさないよう、新しい置き場に無いときだけ読む。 */
export const legacyRunsKey = (session: string, task: number) => `bundles/builder-runs/${session}/${task}.json`;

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
 * 人が設定を変えるまで push が通らない Issue の印。GitHub が ruleset や App の権限で push を断ったときに builder が書く。
 * after は、書いたときの Issue の最後のコメントの id。それより後に信頼された人がコメントするまで、builder はその Issue を取り直さない。
 * 取り直すと、plan を最初から作り直したあげく、最後の push でまた断られる。
 */
export interface Blocked {
  readonly reason: string;
  readonly after: number;
  /** push を断られた作業の進み具合。plan のすべての件が通ったあとなら、取り直したときに作り直さず、そのまま push する。 */
  readonly progress?: unknown;
  /** 進み具合を作った plan の件数。plan が変わっていれば、進み具合は使わない。 */
  readonly items?: number;
}

export const blockedKey = (repo: string, number: number) => `bundles/builder-blocked/${repo}/${number}.json`;

export async function readBlocked(objects: ObjectStore, repo: string, number: number): Promise<Blocked | undefined> {
  try {
    const body = textOf(await objects.get(blockedKey(repo, number)));
    if (body === undefined) return undefined;
    const parsed = JSON.parse(body) as Partial<Blocked>;
    if (typeof parsed.reason !== "string" || typeof parsed.after !== "number") return undefined;
    return { reason: parsed.reason, after: parsed.after, ...(parsed.progress === undefined ? {} : { progress: parsed.progress }), ...(typeof parsed.items === "number" ? { items: parsed.items } : {}) };
  } catch (error) {
    if ((error as { name?: string }).name === "AccessDenied" || (error as { name?: string }).name === "NoSuchKey") return undefined;
    throw error;
  }
}

/** 印を書いたあとに、信頼された人がその Issue にコメントしたか。書き換えたコメントは数えない。 */
export function answeredSince(blocked: Blocked, comments: readonly { readonly id: number; readonly login: string; readonly edited?: boolean }[], trusted: (login: string) => boolean): boolean {
  return comments.some((c) => c.id > blocked.after && c.edited !== true && trusted(c.login));
}

/**
 * 途中で止まった作業の進み具合。予算や回数の上限、続いた失敗、sandbox の故障で止まったときに builder が書く。plan は、進み具合を作った
 * plan の digest。同じ plan で取り直したときは、通した件の続きから始め、通した件を作り直さない。slidev-spot の #6 は、項目 4 まで
 * 通したあとで止まり、取り直すたびに項目 1 から作り直して、回数の上限を使い切った。
 */
export const progressKey = (repo: string, number: number) => `bundles/builder-progress/${repo}/${number}.json`;

export async function readProgress(
  objects: ObjectStore,
  repo: string,
  number: number,
): Promise<{ readonly plan: string; readonly progress: unknown; readonly stopped?: { readonly reason: string; readonly after: number } } | undefined> {
  try {
    const body = textOf(await objects.get(progressKey(repo, number)));
    if (body === undefined) return undefined;
    const parsed = JSON.parse(body) as { plan?: unknown; progress?: unknown; stopped?: { reason?: unknown; after?: unknown } };
    if (typeof parsed.plan !== "string") return undefined;
    const stopped = typeof parsed.stopped?.reason === "string" && typeof parsed.stopped.after === "number" ? { reason: parsed.stopped.reason, after: parsed.stopped.after } : undefined;
    return { plan: parsed.plan, progress: parsed.progress, ...(stopped === undefined ? {} : { stopped }) };
  } catch (error) {
    if ((error as { name?: string }).name === "AccessDenied" || (error as { name?: string }).name === "NoSuchKey") return undefined;
    throw error;
  }
}
