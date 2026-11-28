import { createHash } from "node:crypto";
import { defineDoc } from "@earendil-works/pi-durable";
import type { FormicaEvent } from "@formica/core";

export interface Spec {
  /** なぜやるのか。誰の何が困っていて、やり終えると何が変わるか。エージェントは目的を自分では作れないので、PM が書き出す。 */
  readonly intent?: string;
  readonly userStories: readonly string[];
  readonly requirements: readonly string[];
  readonly successCriteria: readonly string[];
  /** この Issue ではやらないこと。builder が範囲を広げすぎないよう、境目を書く。 */
  readonly nonGoals?: readonly string[];
  /**
   * 作業の境界。Always はいつも守ること、Ask first は人間の Code Owner の承認が要ること、Never はしないこと。
   * askFirstPaths は Ask first のうちファイルで言えるもので、CODEOWNERS と同じ書き方のパス。これに当たるファイルを変える PR は、
   * 固定層の humanReview のパスと同じく、judge が approve せずに人間の Code Owner に回す。文だけの Ask first は builder への
   * 指示で、judge はファイルに結び付けられないので強制しない。
   */
  readonly boundaries?: {
    readonly always?: readonly string[];
    readonly askFirst?: readonly string[];
    readonly askFirstPaths?: readonly string[];
    readonly never?: readonly string[];
  };
}

/** spec の自由文のすべて。印や受け入れ条件が紛れ込んでいないかを確かめるのに使う。 */
export function specTexts(spec: Spec): string[] {
  const b = spec.boundaries ?? {};
  return [spec.intent ?? "", ...spec.userStories, ...spec.requirements, ...spec.successCriteria, ...(spec.nonGoals ?? []), ...(b.always ?? []), ...(b.askFirst ?? []), ...(b.askFirstPaths ?? []), ...(b.never ?? [])];
}

/**
 * spec のコメントの中身の digest。commentOnce が末尾に足す once の印は外して数えるので、PM が同じ spec を書き直したコメントも
 * 同じ digest になる。planner は plan に元にした spec の digest を書き、judge はそれと同じ spec からだけ Ask first のパスを読む。
 */
export function specDigest(body: string): string {
  return createHash("sha256").update(body.replace(/\n\n<!-- formica:once:[^>]*-->$/, "")).digest("hex").slice(0, 16);
}

/** plan のコメントに書く、元にした spec の digest の行。 */
export const SPEC_DIGEST_LINE = /^Spec: ([0-9a-f]{16})$/m;

/** Ask first のパスに書ける形。CODEOWNERS のパスと同じく空白を含まず、見出しや印に見える文字を含まない。 */
export const ASK_FIRST_PATH = /^[A-Za-z0-9_.*?/[\]{},!@+=-]{1,200}$/;

const ASK_FIRST_PATHS_HEADING = "### Ask first paths";

/**
 * PM の spec の本文から Ask first のパスを読む。renderSpec が書いた見出しの下の、バッククォートで囲んだ行だけを読む。
 * 形に合わない行は読まない。
 */
export function askFirstPathsOf(body: string): string[] | undefined {
  const lines = body.split(/\r?\n/);
  // 見出しが二つ以上あれば、どれが renderSpec の書いた節か決められない。前の版は自由文に同じ見出しを書けたので、読まずに
  // undefined を返す。judge はそのとき、PR のどのファイルも人の Code Owner に回す。
  if (lines.filter((line) => line === ASK_FIRST_PATHS_HEADING).length > 1) return undefined;
  const start = lines.indexOf(ASK_FIRST_PATHS_HEADING);
  if (start === -1) return [];
  const paths: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6} /.test(line)) break;
    const match = /^- `([^`]+)`$/.exec(line);
    if (match !== null && ASK_FIRST_PATH.test(match[1]!)) paths.push(match[1]!);
  }
  return paths;
}

/**
 * formica の spec の雛形。Spec Kit の雛形から Acceptance Scenarios を外し、user story、機能要件、成功条件だけを残す。
 * 受け入れ条件は QA が Gherkin で書いて holdout に置くので、PM が書いた受け入れ条件が builder に渡ることはない。
 */
export function renderSpec(title: string, spec: Spec): string {
  const list = (items: readonly string[], prefix: string) => items.map((item, i) => `- ${prefix}-${String(i + 1).padStart(3, "0")} ${item}`).join("\n");
  const bullets = (items: readonly string[] | undefined) => (items ?? []).map((item) => `- ${item}`).join("\n");
  const b = spec.boundaries ?? {};
  // Ask first のパスは、Ask first のすぐ後ろに置く。
  const askFirstPaths = (b.askFirstPaths ?? []).map((path) => `- \`${path}\``);
  const boundaries = [
    ["### Always", bullets(b.always)],
    ["### Ask first", bullets(b.askFirst)],
    [ASK_FIRST_PATHS_HEADING, askFirstPaths.join("\n")],
    ["### Never", bullets(b.never)],
  ].filter(([, body]) => body !== "");
  return [
    `# Feature Specification: ${title}`,
    "",
    ...(spec.intent === undefined || spec.intent.trim() === "" ? [] : ["## Intent", "", spec.intent.trim(), ""]),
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
    ...((spec.nonGoals?.length ?? 0) > 0 ? ["## Non-Goals", "", bullets(spec.nonGoals), ""] : []),
    ...(boundaries.length > 0 ? ["## Boundaries", "", ...boundaries.flatMap(([heading, body]) => [heading!, "", body!, ""])] : []),
  ].join("\n");
}

/** Acceptance Scenarios や Given/When/Then を spec に書かせない。holdout が成り立たなくなるため。 */
export function leaksScenarios(spec: Spec & { readonly title?: string }): string | undefined {
  // 題も spec のコメントに書かれ、planner と QA と builder が読む。題は一行なので、step の形の語のあとにコロンがあるときだけ
  // 断る。"Feature flags for checkout" や "When offline, queue orders" のような題は通す。
  if (spec.title !== undefined && /^\s*(given|when|then|and|but|scenario( outline)?|scenario template|examples|feature|background)\s*:/i.test(spec.title)) return "Specs must not contain Gherkin steps or scenarios; QA writes them.";
  const all = specTexts(spec).join("\n");
  if (/acceptance scenario/i.test(all)) return "Specs must not contain acceptance scenarios; QA writes them.";
  // 箇条書きの記号や番号、引用、強調を落としてから行頭を見る。「- Given」「1. Given」「> **Given**」も step の書き出し。
  const lines = all.split(/\r?\n/).map((line) => line.replace(/^[\s>*_`#|-]*(\(?\d+[.)]\s*)?[\s*_`]*/, ""));
  if (lines.some((line) => /^(given|when|then|and|but|scenario( outline)?|scenario template|examples|feature|background)\b\s*:?/i.test(line))) {
    return "Specs must not contain Gherkin steps or scenarios; QA writes them.";
  }
  return undefined;
}

/**
 * spec の題と自由文に Markdown の見出しがあれば、断る理由を返す。spec の節の見出しは renderSpec が書く。自由文に同じ行を書けば、
 * judge が Ask first のパスの節を読み違え、人の Code Owner に回すはずの PR を回さない。
 */
export function writesHeadings(spec: Spec & { readonly title?: string }): string | undefined {
  const lines = [spec.title ?? "", ...specTexts(spec)].join("\n").split(/\r?\n/);
  // 断るのは renderSpec が書く節の見出しと同じ行だけにする。"# of items shown is 20" のような文は通す。
  return lines.some((line) => SECTION_HEADING.test(line)) ? "Specs may not contain the spec's section headings in their texts; formica writes the sections." : undefined;
}

/** renderSpec が書く節の見出し。 */
const SECTION_HEADING = /^\s{0,3}#{1,6}\s+(feature specification:.*|intent|user stories|user story \d+|requirements|functional requirements|success criteria|non-goals|boundaries|always|ask first|ask first paths|never)\s*#*\s*$/i;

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
 * PM の Slack への投稿が、trust.md の三つのどれに当たるかを記録から決める。関わったスレッドへの返信は、PM が立てたスレッド
 * だけ。相談は新しいスレッドだけ。進捗は新しいスレッドで、前の進捗から一週間近く空いたときだけ。
 * 当たらなければ理由を返す。
 */
export function slackPostFacts(
  record: { readonly threads: readonly string[]; readonly lastProgressAt: number },
  post: { readonly channel: string; readonly purpose: "progress" | "reply" | "consultation"; readonly threadTs?: string },
  now: number,
): { involvedThread: boolean; weeklyProgress: boolean; consultation: boolean } | string {
  if (post.purpose === "reply") {
    if (post.threadTs === undefined) return "A reply needs the thread it answers.";
    const id = `${post.channel}:${post.threadTs}`;
    const involved = record.threads.includes(id);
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
