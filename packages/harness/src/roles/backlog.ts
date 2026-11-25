import { defineDoc } from "@earendil-works/pi-durable";
import type { CandidateKind, FormicaEvent } from "@formica/core";

export type BacklogStatus = "new" | "spec" | "running" | "done" | "failed" | "dropped" | "waiting-harness";

export type BacklogItem = {
  key: string;
  kind: CandidateKind;
  title: string;
  summary: string;
  status: BacklogStatus;
  repo?: string;
  issue?: number;
  thread?: { channel: string; ts: string };
  /** 項目のもとになった障害。どれかがまた起きたら、再発として開き直す。 */
  incidents?: string[];
  specKey?: string;
  /** 触る範囲。重なる task は順に流す。 */
  touches: string[];
  /** 先に merge されていなければならない項目の key。 */
  dependsOn: string[];
  taskId?: number;
  attempts: number;
  /** 最後の結果の短い説明。何回続けても進まなければ、PM が分け直すか捨てる。 */
  note?: string;
  /** 改善待ちの項目の PR が閉じられた時刻。この時刻より後に読み始めた改善だけが、その PR のレビューを入力にしている。 */
  awaitingAfter?: number;
};

/**
 * backlog。PM の会話の document にして history を rewindable にし、いつどの順番で積んだかを、
 * Outer Loop と Harness Improvement Loop があとから読めるようにする。
 */
export const BacklogDoc = defineDoc<{ items: BacklogItem[] }>({
  kind: "formica.backlog",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "current",
  initial: () => ({ items: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

export interface Spec {
  readonly userStories: readonly string[];
  readonly requirements: readonly string[];
  readonly successCriteria: readonly string[];
}

/**
 * formica の spec の雛形。Spec Kit の雛形から Acceptance Scenarios を外し、user story、機能要件、成功条件だけを残す。
 * 受け入れ条件は QA が Gherkin で書いて holdout に置くので、PM が書いた受け入れ条件が builder に渡ることはない。
 */
export function renderSpec(title: string, spec: Spec): string {
  const list = (items: readonly string[], prefix: string) => items.map((item, i) => `- **${prefix}-${String(i + 1).padStart(3, "0")}**: ${item}`).join("\n");
  return [
    `# Feature Specification: ${title}`,
    "",
    "## User Stories",
    "",
    spec.userStories.map((story, i) => `### User Story ${i + 1}\n\n${story}`).join("\n\n"),
    "",
    "## Requirements",
    "",
    "### Functional Requirements",
    "",
    list(spec.requirements, "FR"),
    "",
    "## Success Criteria",
    "",
    list(spec.successCriteria, "SC"),
    "",
  ].join("\n");
}

/** Acceptance Scenarios や Given/When/Then を spec に書かせない。holdout が成り立たなくなるため。 */
export function leaksScenarios(spec: Spec): string | undefined {
  const all = [...spec.userStories, ...spec.requirements, ...spec.successCriteria].join("\n");
  if (/acceptance scenario/i.test(all)) return "Specs must not contain acceptance scenarios; QA writes them.";
  // 箇条書きの記号や番号、引用、強調を落としてから行頭を見る。「- Given」「1. Given」「> **Given**」も step の書き出し。
  const lines = all.split(/\r?\n/).map((line) => line.replace(/^[\s>*_`#|-]*(\(?\d+[.)]\s*)?[\s*_`]*/, ""));
  if (lines.some((line) => /^(given|when|then|and|but|scenario( outline)?|scenario template|examples|feature|background)\b\s*:?/i.test(line))) {
    return "Specs must not contain Gherkin steps or scenarios; QA writes them.";
  }
  return undefined;
}

/** 触る範囲の path を、比べられる形にそろえる。先頭の ./ と末尾の / を落とし、リポジトリ全体は空の文字列にする。 */
const normalize = (path: string): string => path.trim().replace(/^(\.\/)+/, "").replace(/\/+$/, "").replace(/^\.$/, "");

const overlaps = (a: readonly string[], b: readonly string[]): boolean =>
  a.some((rawX) =>
    b.some((rawY) => {
      const x = normalize(rawX);
      const y = normalize(rawY);
      return x === "" || y === "" || x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
    }),
  );

/**
 * dispatch してよいかを決める。WIP の上限、触る範囲の重なり、依存の merge を見る。どれもモデルの判断に任せない。
 * 戻り値が文字列なら、その理由で渡さない。
 */
export function dispatchRefusal(items: readonly BacklogItem[], key: string, limits: { wip: number; stopped: boolean }): string | undefined {
  if (limits.stopped) return "The Inner Loop is stopped by the fixed layer's stop switch.";
  const item = items.find((i) => i.key === key);
  if (item === undefined) return `No backlog item ${key}.`;
  if (item.kind === "coordination") return "Coordination is the PM's own work; use slack_post or open_issue.";
  if (item.specKey === undefined) return "Write the spec first with write_spec.";
  if (item.status === "running") return "It is already running.";
  if (item.status === "done" || item.status === "dropped") return `It is ${item.status}.`;
  if (item.status === "waiting-harness") return "It waits until the harness has improved.";
  // PM に戻された項目は、そのままでは流し直さない。捨てるか、backlog_add で分け直す。
  if (item.status === "failed") return "It failed and came back; drop it or add new items to re-split it.";
  const running = items.filter((i) => i.status === "running");
  if (running.length >= limits.wip) return `The WIP limit of ${limits.wip} is reached.`;
  const clash = running.find((i) => overlaps(i.touches, item.touches));
  if (clash !== undefined) return `It touches the same files as ${clash.key}; it runs after that one.`;
  const pending = item.dependsOn.filter((dep) => items.find((i) => i.key === dep)?.status !== "done");
  if (pending.length > 0) return `It waits for the merge of ${pending.join(", ")}.`;
  return undefined;
}

/**
 * PM が見る Sentry と alarm と反応の集計。文章は入れず、送信元、種類、障害の鍵ごとの件数だけを返す。
 * 信頼しない送信者の文章を PM の会話に入れないためと、件数の推移だけで優先度を決められるようにするため。
 */
export function summarizeSignals(events: readonly FormicaEvent[]): string {
  const counts = new Map<string, number>();
  for (const event of events) {
    const subject = event.refs.incident ?? (event.refs.pullRequest === undefined ? undefined : `${String(event.refs.repo)}#${String(event.refs.pullRequest)}`) ?? "-";
    const key = `${event.source} ${event.type} ${String(subject)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (counts.size === 0) return "No Sentry errors, alarms or reactions in this period.";
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, count]) => `${count}\t${key}`)
    .join("\n");
}

/**
 * 閉じられた PR と harness の改善の知らせを backlog に反映する。モデルには任せない。
 * 直す対象は製品ではなくファクトリーなので、閉じた PR の Issue は harness が良くなるまで待たせ、良くなったら spec から作り直す。
 */
export function applyBacklogEntry(items: BacklogItem[], entry: { readonly kind: string; readonly data?: unknown }): void {
  if (entry.kind === "formica.pr-closed") {
    const taskId = Number((entry.data as { taskId?: number } | undefined)?.taskId);
    const item = items.find((i) => i.taskId === taskId);
    if (item !== undefined) {
      item.status = "waiting-harness";
      const closedAt = Number((entry.data as { closedAt?: number } | undefined)?.closedAt);
      if (Number.isFinite(closedAt)) item.awaitingAfter = closedAt;
      item.note = "Its pull request was closed or reverted; it waits for a harness improvement.";
    }
  } else if (entry.kind === "formica.candidate") {
    // 直して終わった項目と同じ障害の候補がまた来たら、再発として開き直す。モデルの判断には任せない。
    // 開き直すのは障害から作った候補だけ。終わった Issue への新しいコメントのような候補では、終わった仕事をやり直さない。
    // 同じ障害のどれかが起きたら開き直す。Sentry と alarm をまとめた項目は、どちらか片方だけの再発でも開き直す。
    const data = entry.data as { key?: string; incident?: string; incidents?: string[] } | undefined;
    const incidents = data?.incidents ?? (data?.incident === undefined ? [] : [data.incident]);
    const item = items.find((i) => i.status === "done" && (i.key === data?.key || incidents.some((x) => i.incidents?.includes(x) === true || i.key === x)));
    if (item !== undefined && incidents.length > 0) {
      item.status = "new";
      delete item.specKey;
      item.note = "It happened again after it was done.";
    }
  } else if (entry.kind === "formica.harness-improved") {
    // 改善の回が反応を読み始めた時刻より前に閉じられた PR だけが、その改善の入力になっている。後で閉じた PR の項目は、
    // そのレビューを読んだ次の改善まで待たせる。
    const at = Number((entry.data as { at?: number } | undefined)?.at);
    for (const item of items) {
      if (item.status !== "waiting-harness") continue;
      if (item.awaitingAfter !== undefined && !(at >= item.awaitingAfter)) continue;
      delete item.awaitingAfter;
      item.status = "new";
      delete item.specKey;
      item.note = "The harness improved; implement it again from scratch.";
    }
  }
}

/** PM の道具が項目の状態を変えてよいか。変えてよければ undefined、だめなら理由を返す。 */
export function statusChangeRefusal(item: BacklogItem, status: BacklogStatus): string | undefined {
  if (item.status === status) return undefined;
  if (item.status === "running") return "A running item changes when its task ends.";
  // 閉じた PR の Issue は、harness が良くなった知らせでだけ待ちから出る。同じ harness で作り直させない。
  if (item.status === "waiting-harness") return "The item waits for a harness improvement; only that news brings it back.";
  if (item.status === "done") return "The item is done.";
  // 止まった項目は捨てるか、backlog_add で分け直す。同じ項目をそのまま流し直さない。
  if (item.status === "failed" || item.status === "dropped") return status === "dropped" ? undefined : `A ${item.status} item can only be dropped; add new items to re-split it.`;
  if (status === "waiting-harness") return "Only a closed pull request puts an item in waiting-harness.";
  return undefined;
}

/** triage が送った候補の参照。PM が項目を積むとき、Issue とスレッドはモデルの引数ではなくここから取る。 */
export type CandidateRefs = { repo?: string; issue?: number; thread?: { channel: string; ts: string }; incidents?: string[] };

export const CandidateDoc = defineDoc<{ refs: Record<string, CandidateRefs> }>({
  kind: "formica.pm-candidates",
  version: 1,
  scope: "session",
  initial: () => ({ refs: {} }),
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});

/** 届いた候補の参照を覚える。同じ鍵の候補がまた来たら、新しい参照で置き換えずに、無い参照だけを足す。 */
export function rememberCandidate(refs: Record<string, CandidateRefs>, entry: { readonly kind: string; readonly data?: unknown }): void {
  if (entry.kind !== "formica.candidate") return;
  const data = entry.data as { key?: string } & CandidateRefs;
  if (typeof data.key !== "string") return;
  const known = refs[data.key] ?? {};
  refs[data.key] = {
    ...(data.repo === undefined ? {} : { repo: data.repo }),
    ...(data.issue === undefined ? {} : { issue: data.issue }),
    ...(data.thread === undefined ? {} : { thread: { channel: data.thread.channel, ts: data.thread.ts } }),
    ...(data.incidents === undefined ? {} : { incidents: [...data.incidents] }),
    ...known,
  };
}

/**
 * 項目の参照を決める。Issue とスレッドは、publisher がそこへ書き込み、PM がそこで発言してよい理由になるので、triage が
 * 信頼する送り手のイベントから作った候補のものだけを使う。候補の無い、vision から選んだ項目は、リポジトリだけを持てる。
 */
export function itemRefs(candidate: CandidateRefs | undefined, repo: string | undefined): CandidateRefs {
  if (candidate !== undefined) return { ...candidate, ...(candidate.repo === undefined && repo !== undefined ? { repo } : {}) };
  return repo === undefined ? {} : { repo };
}

/** spec でリポジトリを決めてよいか。Issue を持つ項目は、その Issue のリポジトリから動かせない。 */
export function repoChangeRefusal(item: BacklogItem, repo: string): string | undefined {
  if (item.issue !== undefined && item.repo !== undefined && item.repo !== repo) {
    return `${item.key} comes from issue ${item.repo}#${item.issue}; its spec must target ${item.repo}.`;
  }
  return undefined;
}

/** formica が Slack で関わったスレッドと、最後に進捗を書いた時刻。投稿の可否をモデルの申告ではなく記録から決める。 */
export const SlackDoc = defineDoc<{ threads: string[]; lastProgressAt: number }>({
  kind: "formica.pm-slack",
  version: 1,
  scope: "session",
  initial: () => ({ threads: [], lastProgressAt: 0 }),
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * PM の Slack への投稿が、trust.md の三つのどれに当たるかを記録から決める。関わったスレッドへの返信は、formica が書いたか
 * backlog の項目が元にしたスレッドだけ。相談は新しいスレッドだけ。進捗は新しいスレッドで、前の進捗から一週間近く空いたときだけ。
 * 当たらなければ理由を返す。
 */
export function slackPostFacts(
  record: { readonly threads: readonly string[]; readonly lastProgressAt: number },
  items: readonly BacklogItem[],
  post: { readonly channel: string; readonly purpose: "progress" | "reply" | "consultation"; readonly threadTs?: string },
  now: number,
): { involvedThread: boolean; weeklyProgress: boolean; consultation: boolean } | string {
  if (post.purpose === "reply") {
    if (post.threadTs === undefined) return "A reply needs the thread it answers.";
    const id = `${post.channel}:${post.threadTs}`;
    const involved = record.threads.includes(id) || items.some((i) => i.thread !== undefined && `${i.thread.channel}:${i.thread.ts}` === id);
    if (!involved) return "formica takes no part in that thread.";
    return { involvedThread: true, weeklyProgress: false, consultation: false };
  }
  if (post.threadTs !== undefined) return "Progress and consultations start a new thread.";
  if (post.purpose === "progress") {
    if (now - record.lastProgressAt < WEEK_MS - 24 * 60 * 60 * 1000) return "The progress for this week was already posted.";
    return { involvedThread: false, weeklyProgress: true, consultation: false };
  }
  return { involvedThread: false, weeklyProgress: false, consultation: true };
}

/** spec を書いてよいのは、まだ流していない項目だけ。走っている、待っている、終わった項目の spec と触る範囲は変えない。 */
export function specChangeRefusal(item: Pick<BacklogItem, "key" | "status">): string | undefined {
  return item.status === "new" || item.status === "spec" ? undefined : `${item.key} is ${item.status}; its spec cannot change now.`;
}
