import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { signGitHub } from "@formica/connectors";
import { authorized, Router, unauthorized } from "./http.ts";

type User = { login: string; type?: "User" | "Bot" };

interface Issue {
  number: number;
  title: string;
  body: string;
  user: User;
  labels: { name: string }[];
  state: "open" | "closed";
  comments: { id: number; body: string; user: User; edited?: boolean }[];
  /** ラベルを付けた記録。本物の Issue の events と同じく、誰がどのラベルを付けたかを返す。 */
  labelEvents?: { label: string; actor: string }[];
  reopenEvents?: string[];
  /** 本文を最後に書き換えた人。GraphQL の editor で返す。 */
  editedBy?: string;
  /** 本文を書き換えた人を、書き換えた順にすべて。GraphQL の userContentEdits と同じく、最後の人のほかも返す。 */
  editors?: string[];
  /** 題を変えた人を、変えた順にすべて。 */
  renamers?: string[];
  /** 題を最後に変えた人。GraphQL の RenamedTitleEvent で返す。 */
  renamedBy?: string;
  assignees?: User[];
  pull_request?: {
    head: string;
    base: string;
    merged: boolean;
    head_sha: string;
    reviews?: { id: number; user: User; state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED"; body: string; commit_id: string; editedBy?: string; editors?: string[] }[];
    requested?: string[];
    autoMerge?: boolean;
    ciPassed?: string;
  };
}

export interface Recorded {
  readonly at: string;
  readonly action: string;
  readonly repo: string;
  readonly detail: Record<string, unknown>;
}

export interface MockGitHubOptions {
  /** formica の GitHub App のトークン。これを持つ要求だけが書き込める。 */
  readonly token: string;
  /** イベントの差し込みと記録の読み出しに使う、テストとデモのためのトークン。 */
  readonly adminToken: string;
  readonly webhookUrl?: string;
  readonly webhookSecret: string;
  /** formica が書き込んだときの名前。connector はこの login の発言を自分のものとして落とす。 */
  readonly appLogin: string;
  /** PR を開いてから CI の結果を送るまでの時間。 */
  readonly ciDelayMs?: number;
  /** 役割ごとの GitHub App。トークンから、書き込んだ App の login を決める。 */
  readonly apps?: Readonly<Record<string, string>>;
  /**
   * branch の ruleset。auto-merge を付けた PR は、head の commit の CI が通り、ここに挙げた login の approve がその commit に
   * そろったときに GitHub が merge する。どの App も直接は merge しない。
   */
  readonly requiredApprovers?: readonly string[] | Readonly<Record<string, readonly string[]>>;
  /** ruleset が merge の条件にする commit status の context。リポジトリごとに決める。formica のリポジトリでは採点する Job の決定。 */
  readonly requiredStatuses?: Readonly<Record<string, readonly string[]>>;
  /**
   * status の context ごとに、付けてよい App の login。本物の ruleset が integration_id で status の出どころを縛るのと同じく、
   * ほかの App が同じ context を付けても受けない。
   */
  readonly statusWriters?: Readonly<Record<string, string>>;
  /** formica/ の branch に push してよい App の login。本物の ruleset が builder と Meta の App だけを bypass に入れるのと同じ。無ければどの App でもよい。 */
  readonly pushers?: readonly string[] | Readonly<Record<string, readonly string[]>>;
  /**
   * 状態の置き場。渡すと、git の置き場と Issue、PR、記録をここに書き、起動し直したときに読み戻す。本物の GitHub は Pod が
   * 入れ替わっても Issue を失わないので、cluster の mock も永続の volume に置き、formica の DB が覚えている番号とずれないようにする。
   */
  readonly stateDir?: string;
}

/** stateDir に書く mock の状態。 */
interface SavedState {
  readonly issues: [string, Issue[]][];
  readonly recorded: Recorded[];
  readonly nextComment: number;
  readonly suites: [string, { app: { slug: string }; status: string; conclusion: string | null }[]][];
  readonly statuses: [string, Record<string, string>][];
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=mock", "-c", "user.email=mock@invalid", ...args], { cwd, encoding: "utf8" }).trim();

/**
 * mock-github。formica が使う REST の範囲を本物と同じ形で返し、git の置き場も兼ねる。webhook は本物と同じ形で、
 * 署名を付けて送る。テストとデモのためにイベントを差し込む API と、formica が書き込んだ内容を記録する仕組みを持つ。
 */
export class MockGitHub {
  readonly #options: MockGitHubOptions;
  readonly #root: string;
  #saving: NodeJS.Timeout | undefined;
  readonly #issues = new Map<string, Issue[]>();
  readonly #visibility = new Map<string, "public" | "private" | "internal">();
  recorded: Recorded[] = [];
  readonly #delivered: { event: string; delivery: string; status: number }[] = [];
  #server: Server | undefined;
  #nextComment = 1;
  #ciConclusion = new Map<string, "success" | "failure">();
  #ciWorkflows = new Map<string, number>();
  readonly #suites = new Map<string, { app: { slug: string }; status: string; conclusion: string | null }[]>();
  /** commit ごとの status。context ごとに最後の state を持つ。 */
  readonly #statuses = new Map<string, Record<string, string>>();

  constructor(options: MockGitHubOptions) {
    this.#options = options;
    if (options.stateDir === undefined) {
      this.#root = mkdtempSync(join(tmpdir(), "mock-github-"));
      return;
    }
    this.#root = join(options.stateDir, "git");
    mkdirSync(this.#root, { recursive: true });
    const file = join(options.stateDir, "state.json");
    if (!existsSync(file)) return;
    const saved = JSON.parse(readFileSync(file, "utf8")) as SavedState;
    for (const [repo, issues] of saved.issues) this.#issues.set(repo, issues);
    this.recorded = saved.recorded;
    this.#nextComment = saved.nextComment;
    for (const [key, suites] of saved.suites) this.#suites.set(key, suites);
    for (const [key, statuses] of saved.statuses) this.#statuses.set(key, statuses);
  }

  /** 状態を少し遅らせて書く。一つの要求の中で記録のあとに続く書き換えも、同じ書き込みに入れる。 */
  #persist(): void {
    const dir = this.#options.stateDir;
    if (dir === undefined || this.#saving !== undefined) return;
    this.#saving = setTimeout(() => {
      this.#saving = undefined;
      this.#writeState(dir);
    }, 100);
  }

  #writeState(dir: string): void {
    const state: SavedState = {
      issues: [...this.#issues.entries()],
      recorded: this.recorded,
      nextComment: this.#nextComment,
      suites: [...this.#suites.entries()],
      statuses: [...this.#statuses.entries()],
    };
    // 途中で止まっても前の状態が残るよう、別の名前に書いてから置き換える。
    const file = join(dir, "state.json");
    writeFileSync(`${file}.tmp`, JSON.stringify(state));
    renameSync(`${file}.tmp`, file);
  }

  #repoPath(repo: string): string {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`bad repo ${repo}`);
    return join(this.#root, `${repo}.git`);
  }

  /** 初めの中身を持つリポジトリを作る。main に一つ commit を置く。 */
  createRepo(repo: string, files: string): void {
    const bare = this.#repoPath(repo);
    // 状態の置き場にもうあるリポジトリは作り直さない。Issue を開く前に Pod が入れ替わり、state.json がまだ無いときも同じ。
    if (this.#options.stateDir !== undefined && existsSync(join(bare, "HEAD"))) {
      if (!this.#issues.has(repo)) this.#issues.set(repo, []);
      this.#persist();
      return;
    }
    mkdirSync(bare, { recursive: true });
    git(bare, "init", "-q", "--bare", "-b", "main");
    git(bare, "config", "http.receivepack", "true");
    // 本物の ruleset と同じく、App は formica/ の下の branch にしか push できない。main を書き換えられるのは、条件がそろった
    // ときの merge だけ。REMOTE_USER は smart HTTP で来た push にだけ付くので、mock 自身の merge は止めない。
    writeFileSync(
      join(bare, "hooks", "pre-receive"),
      `#!/bin/sh\n[ -z "$REMOTE_USER" ] && exit 0\n${this.#pushers(repo) === undefined ? "" : `case " ${(this.#pushers(repo) ?? []).join(" ")} " in *" $REMOTE_USER "*) ;; *) echo "$REMOTE_USER may not push to formica/ branches; refused by the ruleset" >&2; exit 1 ;; esac\n`}while read -r old new ref; do\n  case "$ref" in refs/heads/formica/*) ;; *) echo "push to $ref is refused by the ruleset" >&2; exit 1 ;; esac\ndone\n`,
      { mode: 0o755 },
    );
    const work = mkdtempSync(join(tmpdir(), "mock-seed-"));
    cpSync(files, work, { recursive: true });
    git(work, "init", "-q", "-b", "main");
    git(work, "add", "-A");
    git(work, "commit", "-qm", "initial");
    git(work, "push", "-q", bare, "main");
    rmSync(work, { recursive: true, force: true });
    this.#issues.set(repo, []);
    this.#persist();
  }

  /** 次に開く PR の CI の結果を決める。既定は success。 */
  setCiConclusion(repo: string, conclusion: "success" | "failure"): void {
    this.#ciConclusion.set(repo, conclusion);
  }

  /** CI の workflow の数。GitHub Actions は workflow ごとに check suite を作る。 */
  setCiWorkflows(repo: string, workflows: number): void {
    this.#ciWorkflows.set(repo, workflows);
  }

  #contents(repo: string, path: string, ref: string) {
    try {
      return { status: 200, body: { encoding: "base64", content: Buffer.from(this.fileOnBranch(repo, ref, path)).toString("base64") } };
    } catch {
      return { status: 404, body: { message: "Not Found" } };
    }
  }

  fileOnBranch(repo: string, branch: string, path: string): string {
    return git(this.#repoPath(repo), "show", `${branch}:${path}`);
  }

  /** branch を git bundle にして返す。ベンチマークが merge 後の中身を sandbox に戻すのに使う。 */
  bundle(repo: string, branch: string): { sha: string; bytes: Uint8Array } {
    const bare = this.#repoPath(repo);
    const path = join(mkdtempSync(join(tmpdir(), "mock-bundle-")), "branch.bundle");
    git(bare, "bundle", "create", "-q", path, `refs/heads/${branch}`);
    const bytes = new Uint8Array(readFileSync(path));
    rmSync(dirname(path), { recursive: true, force: true });
    return { sha: this.head(repo, branch), bytes };
  }

  head(repo: string, branch: string): string {
    return git(this.#repoPath(repo), "rev-parse", `refs/heads/${branch}`);
  }

  issues(repo: string): readonly Issue[] {
    return this.#issues.get(repo) ?? [];
  }

  /** そのリポジトリが mock にあるか。 */
  hasRepo(repo: string): boolean {
    return this.#issues.has(repo);
  }

  /** その Issue が mock にあるか。 */
  hasIssue(repo: string, number: number): boolean {
    return this.#issues.get(repo)?.some((i) => i.number === number) === true;
  }

  get deliveries(): readonly { event: string; delivery: string; status: number }[] {
    return this.#delivered;
  }

  #issue(repo: string, number: number): Issue {
    const issue = this.#issues.get(repo)?.find((i) => i.number === number);
    if (issue === undefined) throw new Error(`no issue ${repo}#${number}`);
    return issue;
  }

  #nextNumber(repo: string): number {
    return Math.max(0, ...(this.#issues.get(repo) ?? []).map((i) => i.number)) + 1;
  }

  #record(action: string, repo: string, detail: Record<string, unknown>): void {
    this.recorded.push({ at: new Date().toISOString(), action, repo, detail });
    this.#persist();
  }

  async #webhook(event: string, payload: Record<string, unknown>): Promise<void> {
    if (this.#options.webhookUrl === undefined) return;
    const body = JSON.stringify(payload);
    const delivery = randomUUID();
    const response = await fetch(this.#options.webhookUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": delivery,
        "x-hub-signature-256": signGitHub(this.#options.webhookSecret, body),
      },
      body,
    }).catch(() => undefined);
    this.#delivered.push({ event, delivery, status: response?.status ?? 0 });
  }

  #repoPayload(repo: string) {
    return { full_name: repo, name: repo.split("/")[1], owner: { login: repo.split("/")[0] } };
  }

  // ---- テストとデモのための差し込み ----

  /** リポジトリを公開か非公開にする。既定は非公開。 */
  setVisibility(repo: string, visibility: "public" | "private" | "internal"): void {
    this.#visibility.set(repo, visibility);
  }

  /** 人が Issue を立てる。再生では、記録した Issue と同じ番号で立て直せる。 */
  async openIssue(repo: string, issue: { title: string; body: string; user: string; number?: number }): Promise<number> {
    const taken = issue.number !== undefined && this.#issues.get(repo)?.some((i) => i.number === issue.number) === true;
    const number = issue.number !== undefined && !taken ? issue.number : this.#nextNumber(repo);
    const created: Issue = { number, title: issue.title, body: issue.body, user: { login: issue.user }, labels: [], state: "open", comments: [] };
    this.#issues.get(repo)!.push(created);
    this.#persist();
    await this.#webhook("issues", { action: "opened", issue: created, sender: created.user, repository: this.#repoPayload(repo) });
    return number;
  }

  async label(repo: string, number: number, label: string, by: string): Promise<void> {
    const issue = this.#issue(repo, number);
    issue.labels.push({ name: label });
    issue.labelEvents = [...(issue.labelEvents ?? []), { label, actor: by }];
    this.#persist();
    await this.#webhook("issues", { action: "labeled", label: { name: label }, issue, sender: { login: by }, repository: this.#repoPayload(repo) });
  }

  async comment(repo: string, number: number, body: string, by: string): Promise<void> {
    const issue = this.#issue(repo, number);
    const comment = { id: this.#nextComment++, body, user: { login: by } };
    issue.comments.push(comment);
    this.#persist();
    await this.#webhook("issue_comment", { action: "created", issue, comment, sender: { login: by }, repository: this.#repoPayload(repo) });
  }

  /** 書き込める人が Issue か PR の本文を書き換える。 */
  editBody(repo: string, number: number, body: string, by: string): void {
    const issue = this.#issue(repo, number);
    issue.body = body;
    issue.editedBy = by;
    issue.editors = [...(issue.editors ?? []), by];
    this.#persist();
  }

  /** 書き込める人が Issue か PR の題を変える。 */
  rename(repo: string, number: number, title: string, by: string): void {
    const issue = this.#issue(repo, number);
    issue.title = title;
    issue.renamedBy = by;
    issue.renamers = [...(issue.renamers ?? []), by];
    this.#persist();
  }

  /** 書き込める人が PR のレビューの本文を書き換える。GraphQL の editor で書き換えた人を返す。 */
  editReview(repo: string, number: number, id: number, body: string, by: string): void {
    const review = this.#issue(repo, number).pull_request?.reviews?.find((r) => r.id === id);
    if (review === undefined) throw new Error(`no review ${id}`);
    review.body = body;
    review.editedBy = by;
    review.editors = [...(review.editors ?? []), by];
    this.#persist();
  }

  /** 書き込める人が PR のレビューを取り下げる。本文は残り、state だけが DISMISSED になる。 */
  dismissReview(repo: string, number: number, id: number): void {
    const review = this.#issue(repo, number).pull_request?.reviews?.find((r) => r.id === id);
    if (review === undefined) throw new Error(`no review ${id}`);
    review.state = "DISMISSED";
    this.#persist();
  }

  /** 書き込める人がコメントを書き換える。REST には書き換えた人が載らず、updated_at だけが進む。 */
  editComment(repo: string, number: number, id: number, body: string): void {
    const comment = this.#issue(repo, number).comments.find((c) => c.id === id);
    if (comment === undefined) throw new Error(`no comment ${id}`);
    comment.body = body;
    comment.edited = true;
    this.#persist();
  }

  /** 人が Issue を閉じる。やらないと決めた Issue を、人が GitHub で閉じるときと同じ知らせを送る。 */
  async closeIssue(repo: string, number: number, by: string): Promise<void> {
    const issue = this.#issue(repo, number);
    if (issue.pull_request !== undefined) throw new Error(`#${number} is a pull request; close it with a review`);
    issue.state = "closed";
    this.#persist();
    await this.#webhook("issues", { action: "closed", issue: this.#issuePayload(repo, issue), sender: { login: by }, repository: this.#repoPayload(repo) });
  }

  /** 人が閉じた Issue を開き直す。 */
  async reopenIssueAs(repo: string, number: number, by: string): Promise<void> {
    const issue = this.#issue(repo, number);
    issue.reopenEvents = [...(issue.reopenEvents ?? []), by];
    issue.state = "open";
    this.#persist();
    await this.#webhook("issues", { action: "reopened", issue: this.#issuePayload(repo, issue), sender: { login: by }, repository: this.#repoPayload(repo) });
  }

  /** 人が Issue のラベルを外す。 */
  async unlabel(repo: string, number: number, label: string, by: string): Promise<void> {
    const issue = this.#issue(repo, number);
    if (!issue.labels.some((l) => l.name === label)) return;
    issue.labels = issue.labels.filter((l) => l.name !== label);
    this.#persist();
    await this.#webhook("issues", { action: "unlabeled", label: { name: label }, issue, sender: { login: by }, repository: this.#repoPayload(repo) });
  }

  /** 人間がレビューを付けて PR を閉じる。直さずに閉じるのが formica への関わり方。 */
  async closeWithReview(repo: string, number: number, review: string, by: string): Promise<void> {
    const pr = this.#issue(repo, number);
    pr.state = "closed";
    this.#persist();
    await this.#webhook("pull_request_review", {
      action: "submitted",
      review: { state: "changes_requested", body: review, user: { login: by } },
      pull_request: { number, title: pr.title, body: pr.body, user: pr.user },
      sender: { login: by },
      repository: this.#repoPayload(repo),
    });
    await this.#webhook("pull_request", {
      action: "closed",
      pull_request: { number, merged: false, title: pr.title, body: pr.body, user: pr.user },
      sender: { login: by },
      repository: this.#repoPayload(repo),
    });
  }

  /** 本物の GitHub Actions と同じく、workflow ごとに check suite を作り、順に終える。最後の workflow が結果を決める。 */
  async #ci(repo: string, number: number, sha: string): Promise<void> {
    const branch = this.#issue(repo, number).pull_request?.head ?? null;
    const workflows = this.#ciWorkflows.get(repo) ?? 1;
    const suites = Array.from({ length: workflows }, () => ({ app: { slug: "github-actions" }, status: "in_progress", conclusion: null as string | null }));
    this.#suites.set(`${repo}@${sha}`, suites);
    for (const [index, suite] of suites.entries()) {
      await new Promise((resolve) => setTimeout(resolve, this.#options.ciDelayMs ?? 50));
      suite.status = "completed";
      suite.conclusion = index === suites.length - 1 ? (this.#ciConclusion.get(repo) ?? "success") : "success";
      this.#persist();
      await this.#webhook("check_suite", {
        action: "completed",
        check_suite: { conclusion: suite.conclusion, head_sha: sha, head_branch: branch, pull_requests: [{ number }], app: { slug: "github-actions" } },
        repository: this.#repoPayload(repo),
        sender: { login: "github-actions[bot]", type: "Bot" },
      });
    }
    const pr = this.#issue(repo, number);
    if (suites.every((x) => x.conclusion === "success") && pr.pull_request !== undefined && pr.pull_request.head_sha === sha) {
      pr.pull_request.ciPassed = sha;
      this.#persist();
      await this.#maybeMerge(repo, pr);
    }
  }

  /** リポジトリごとの、formica/ の branch に push してよい App。配列ならすべてのリポジトリに、表ならその行か * の行に従う。 */
  #pushers(repo: string): readonly string[] | undefined {
    const pushers = this.#options.pushers;
    if (pushers === undefined || Array.isArray(pushers)) return pushers as readonly string[] | undefined;
    const table = pushers as Readonly<Record<string, readonly string[]>>;
    return table[repo] ?? table["*"];
  }

  /**
   * リポジトリごとの、approve が要る login。配列ならすべてのリポジトリに、表ならそのリポジトリの行に、無ければ * の行に従う。
   * formica のリポジトリは judge ではなく採点する Job の status を待つので、表で空にできる。
   */
  #approvers(repo: string): readonly string[] {
    const approvers = this.#options.requiredApprovers;
    if (approvers === undefined) return [];
    if (Array.isArray(approvers)) return approvers as readonly string[];
    const table = approvers as Readonly<Record<string, readonly string[]>>;
    return table[repo] ?? table["*"] ?? [];
  }

  /** 要求のトークンが、どの App のものか。どれでもなければ undefined。 */
  #caller(headers: IncomingMessage["headers"]): User | undefined {
    if (authorized(headers, this.#options.token)) return { login: this.#options.appLogin, type: "Bot" };
    for (const [token, login] of Object.entries(this.#options.apps ?? {})) if (authorized(headers, token)) return { login, type: "Bot" };
    return undefined;
  }

  /** ruleset の条件がそろった auto-merge の PR を merge する。 */
  async #maybeMerge(repo: string, pr: Issue): Promise<void> {
    const pull = pr.pull_request;
    if (pull === undefined || pr.state !== "open" || pull.merged || pull.autoMerge !== true) return;
    if (pull.ciPassed !== pull.head_sha) return;
    const statuses = this.#options.requiredStatuses;
    for (const context of statuses?.[repo] ?? statuses?.["*"] ?? []) {
      if (this.#statuses.get(`${repo}@${pull.head_sha}`)?.[context] !== "success") return;
    }
    for (const login of this.#approvers(repo)) {
      const latest = (pull.reviews ?? []).filter((r) => r.user.login === login && r.state !== "COMMENTED").at(-1);
      if (latest?.state !== "APPROVED" || latest.commit_id !== pull.head_sha) return;
    }
    const merged = this.#squash(repo, pr);
    this.#record("pull_request.merge", repo, { number: pr.number, sha: merged });
    await this.#webhook("pull_request", { action: "closed", pull_request: { number: pr.number, merged: true, title: pr.title, body: pr.body, user: pr.user }, sender: { login: "github-merge-queue[bot]", type: "Bot" }, repository: this.#repoPayload(repo) });
    await this.#closeLinked(repo, pr, { login: "github-merge-queue[bot]", type: "Bot" });
  }

  /** 本物と同じく、merge した PR の本文の Closes #N が指す Issue を閉じる。 */
  async #closeLinked(repo: string, pr: Issue, by: User): Promise<void> {
    for (const match of pr.body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?) #(\d+)\b/gi)) {
      const issue = this.#issues.get(repo)?.find((i) => i.number === Number(match[1]) && i.pull_request === undefined);
      if (issue === undefined || issue.state !== "open") continue;
      issue.state = "closed";
      this.#persist();
      await this.#webhook("issues", { action: "closed", issue: this.#issuePayload(repo, issue), sender: by, repository: this.#repoPayload(repo) });
    }
  }

  #issuePayload(repo: string, issue: Issue) {
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body,
      user: issue.user,
      state: issue.state,
      labels: issue.labels,
      assignees: issue.assignees ?? [],
      comments: issue.comments.length,
      ...(issue.pull_request === undefined ? {} : { pull_request: { url: `http://mock-github/${repo}/pull/${issue.number}` } }),
    };
  }

  // ---- HTTP ----

  async listen(port: number, host = "127.0.0.1"): Promise<Server> {
    const { adminToken } = this.#options;
    const router = new Router().raw((request, response) => this.#git(request, response));
    type Authed = (request: Parameters<Parameters<Router["on"]>[2]>[0], params: Record<string, string>, app: User) => ReturnType<Parameters<Router["on"]>[2]>;
    // 書き込みの要求は、答えたあとに状態を書く。要求の中のどの書き換えも、記録の有る無しにかかわらず残る。
    const write = (handler: Authed): Parameters<Router["on"]>[2] => (request, params) => {
      const app = this.#caller(request.headers);
      if (app === undefined) return unauthorized;
      const answer = handler(request, params, app);
      void Promise.resolve(answer).finally(() => this.#persist());
      return answer;
    };
    router
      .on("POST", "/repos/:owner/:repo/pulls", write((request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const body = request.json<{ title: string; head: string; base: string; body: string }>();
        const sha = this.head(repo, body.head);
        const number = this.#nextNumber(repo);
        const pr: Issue = {
          number,
          title: body.title,
          body: body.body,
          user: app,
          labels: [],
          state: "open",
          comments: [],
          pull_request: { head: body.head, base: body.base, merged: false, head_sha: sha },
        };
        this.#issues.get(repo)!.push(pr);
        this.#record("pull_request.create", repo, { number, head: body.head, base: body.base, title: body.title });
        void this.#webhook("pull_request", { action: "opened", pull_request: { number, title: pr.title, user: app, head: { sha, ref: body.head } }, sender: app, repository: this.#repoPayload(repo) });
        void this.#ci(repo, number, sha);
        return { status: 201, body: { number, node_id: `PR_${repo.replace("/", "__")}_${number}`, html_url: `http://mock-github/${repo}/pull/${number}`, head: { sha } } };
      }))
      // リポジトリの既定のブランチと、誰が読めるか。mock のリポジトリは既定で非公開にする。
      .on("GET", "/repos/:owner/:repo", write((_r, p) => {
        const repo = `${p.owner}/${p.repo}`;
        const visibility = this.#visibility.get(repo) ?? "private";
        return { status: 200, body: { ...this.#repoPayload(repo), default_branch: "main", private: visibility !== "public", visibility } };
      }))
      // 本物の GitHub は持ち主の誤りをここで返す。mock は誤りの無い CODEOWNERS として空を返す。
      .on("GET", "/repos/:owner/:repo/codeowners/errors", write(() => ({ status: 200, body: { errors: [] } })))
      .on("GET", "/repos/:owner/:repo/contents/:dir/:file", write((request, p) => this.#contents(`${p.owner}/${p.repo}`, `${decodeURIComponent(p.dir!)}/${decodeURIComponent(p.file!)}`, request.query.get("ref") ?? "main")))
      .on("GET", "/repos/:owner/:repo/contents/:file", write((request, p) => this.#contents(`${p.owner}/${p.repo}`, decodeURIComponent(p.file!), request.query.get("ref") ?? "main")))
      .on("GET", "/repos/:owner/:repo/pulls", write((request, p) => {
        const repo = `${p.owner}/${p.repo}`;
        const head = request.query.get("head")?.split(":").at(-1);
        const all = request.query.get("state") === "all";
        const open = this.issues(repo).filter((i) => i.pull_request !== undefined && (all || i.state === "open") && (head === undefined || i.pull_request.head === head));
        return { status: 200, body: open.map((i) => ({ number: i.number, html_url: `http://mock-github/${repo}/pull/${i.number}`, head: { sha: i.pull_request!.head_sha }, user: i.user })) };
      }))
      .on("GET", "/repos/:owner/:repo/commits/:sha/check-suites", write((_r, p) => {
        return { status: 200, body: { check_suites: this.#suites.get(`${p.owner}/${p.repo}@${p.sha}`) ?? [] } };
      }))
      .on("GET", "/repos/:owner/:repo/pulls/:number/files", write((request, p) => {
        const pr = this.#issue(`${p.owner}/${p.repo}`, Number(p.number));
        if (pr.pull_request === undefined || request.query.get("page") !== "1") return { status: 200, body: [] };
        const bare = this.#repoPath(`${p.owner}/${p.repo}`);
        const names = git(bare, "diff", "--no-renames", "--name-only", `${pr.pull_request.base}...${pr.pull_request.head_sha}`).split("\n").filter((n) => n !== "");
        return { status: 200, body: names.map((filename) => ({ filename })) };
      }))
      .on("PATCH", "/repos/:owner/:repo/pulls/:number", write((request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const pr = this.#issue(repo, Number(p.number));
        if (pr.pull_request === undefined) return { status: 404, body: { message: "Not Found" } };
        const { body } = request.json<{ body?: string }>();
        if (typeof body === "string") pr.body = body;
        this.#record("pull_request.update", repo, { number: pr.number, by: app.login });
        return { status: 200, body: { number: pr.number } };
      }))
      .on("GET", "/repos/:owner/:repo/pulls/:number", write((_r, p) => {
        const pr = this.#issue(`${p.owner}/${p.repo}`, Number(p.number));
        return {
          status: 200,
          body: {
            number: pr.number,
            node_id: `PR_${p.owner}__${p.repo}_${pr.number}`,
            title: pr.title,
            body: pr.body,
            user: pr.user,
            state: pr.state,
            merged: pr.pull_request?.merged ?? false,
            head: { sha: pr.pull_request?.head_sha, ref: pr.pull_request?.head },
            requested_reviewers: (pr.pull_request?.requested ?? []).map((login) => ({ login })),
            auto_merge: pr.pull_request?.autoMerge === true ? { merge_method: "squash" } : null,
          },
        };
      }))
      .on("PUT", "/repos/:owner/:repo/pulls/:number/merge", write((request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const pr = this.#issue(repo, Number(p.number));
        const { sha } = request.json<{ sha?: string }>();
        if (pr.pull_request === undefined || pr.state !== "open") return { status: 405, body: { message: "Pull Request is not mergeable" } };
        if (sha !== undefined && sha !== pr.pull_request.head_sha) return { status: 409, body: { message: "Head branch was modified" } };
        // ruleset があれば、条件がそろうまで merge を拒む。本物の GitHub と同じく、App が直接 merge して条件を飛ばせない。
        if (this.#approvers(repo).length > 0 || (this.#options.requiredStatuses?.[repo] ?? this.#options.requiredStatuses?.["*"] ?? []).length > 0) return { status: 405, body: { message: "Repository rule violations found: required reviews and status checks" } };
        const merged = this.#squash(repo, pr);
        this.#record("pull_request.merge", repo, { number: pr.number, sha: merged });
        void this.#webhook("pull_request", { action: "closed", pull_request: { number: pr.number, merged: true, title: pr.title, body: pr.body, user: pr.user }, sender: app, repository: this.#repoPayload(repo) }).then(() => this.#closeLinked(repo, pr, app));
        return { status: 200, body: { merged: true, sha: merged } };
      }))
      .on("GET", "/repos/:owner/:repo/issues/:number/comments", write((request, p) => {
        const comments = this.#issue(`${p.owner}/${p.repo}`, Number(p.number)).comments;
        const at = "2026-01-01T00:00:00Z";
        return {
          status: 200,
          body: request.query.get("page") === "1" ? comments.map((c) => ({ id: c.id, body: c.body, user: c.user, created_at: at, updated_at: c.edited === true ? "2026-01-02T00:00:00Z" : at })) : [],
        };
      }))
      .on("GET", "/repos/:owner/:repo/issues", write((request, p) => {
        const repo = `${p.owner}/${p.repo}`;
        const state = request.query.get("state") ?? "open";
        const labels = (request.query.get("labels") ?? "").split(",").filter((l) => l !== "");
        const page = Number(request.query.get("page") ?? "1");
        const all = [...(this.#issues.get(repo) ?? [])]
          .reverse()
          .filter((i) => state === "all" || i.state === state)
          .filter((i) => labels.every((l) => i.labels.some((x) => x.name === l)));
        return { status: 200, body: all.slice((page - 1) * 100, page * 100).map((i) => this.#issuePayload(repo, i)) };
      }))
      .on("PATCH", "/repos/:owner/:repo/issues/:number", write(async (request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const issue = this.#issue(repo, Number(p.number));
        const { state } = request.json<{ state?: string }>();
        if (state === "open" && issue.state !== "open" && issue.pull_request === undefined) {
          issue.state = "open";
          issue.reopenEvents = [...(issue.reopenEvents ?? []), app.login];
          this.#record("issue.reopen", repo, { number: issue.number, by: app.login });
          await this.#webhook("issues", { action: "reopened", issue: this.#issuePayload(repo, issue), sender: app, repository: this.#repoPayload(repo) });
        }
        return { status: 200, body: this.#issuePayload(repo, issue) };
      }))
      .on("GET", "/repos/:owner/:repo/issues/:number", write((_r, p) => {
        const repo = `${p.owner}/${p.repo}`;
        // GitHub と同じく、無い Issue は 404 で答える。spec の lint は、依存する Issue があるかをこれで確かめる。
        const issue = this.#issues.get(repo)?.find((i) => i.number === Number(p.number));
        if (issue === undefined) return { status: 404, body: { message: "Not Found" } };
        return { status: 200, body: this.#issuePayload(repo, issue) };
      }))
      .on("GET", "/repos/:owner/:repo/issues/:number/events", write((request, p) => {
        const issue = this.#issue(`${p.owner}/${p.repo}`, Number(p.number));
        const events = [
          ...(issue.labelEvents ?? []).map((e, i) => ({ id: i + 1, event: "labeled", label: { name: e.label }, actor: { login: e.actor } })),
          ...(issue.reopenEvents ?? []).map((login, i) => ({ id: 100_000 + i, event: "reopened", actor: { login } })),
        ];
        return { status: 200, body: request.query.get("page") === "1" ? events : [] };
      }))
      .on("POST", "/repos/:owner/:repo/issues/:number/labels", write(async (request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const issue = this.#issue(repo, Number(p.number));
        const { labels } = request.json<{ labels: string[] }>();
        for (const name of labels) {
          if (issue.labels.some((l) => l.name === name)) continue;
          issue.labels.push({ name });
          issue.labelEvents = [...(issue.labelEvents ?? []), { label: name, actor: app.login }];
          this.#record("issue.label", repo, { number: issue.number, label: name, by: app.login });
          await this.#webhook("issues", { action: "labeled", label: { name }, issue: this.#issuePayload(repo, issue), sender: app, repository: this.#repoPayload(repo) });
        }
        return { status: 200, body: issue.labels };
      }))
      .on("DELETE", "/repos/:owner/:repo/issues/:number/labels/:name", write(async (_r, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const issue = this.#issue(repo, Number(p.number));
        const name = decodeURIComponent(p.name!);
        if (!issue.labels.some((l) => l.name === name)) return { status: 404, body: { message: "Label does not exist" } };
        issue.labels = issue.labels.filter((l) => l.name !== name);
        this.#record("issue.unlabel", repo, { number: issue.number, label: name, by: app.login });
        await this.#webhook("issues", { action: "unlabeled", label: { name }, issue: this.#issuePayload(repo, issue), sender: app, repository: this.#repoPayload(repo) });
        return { status: 200, body: issue.labels };
      }))
      .on("POST", "/repos/:owner/:repo/issues/:number/assignees", write(async (request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const issue = this.#issue(repo, Number(p.number));
        const { assignees } = request.json<{ assignees: string[] }>();
        // GitHub は App の bot を Issue に割り当てない。bot の login を渡すと 403 を返す。本物と同じにし、formica が割り当てで
        // Issue を持つ形に戻らないようにする。
        if (assignees.some((login) => login.endsWith("[bot]"))) return { status: 403, body: { message: "Forbidden" } };
        issue.assignees = issue.assignees ?? [];
        for (const login of assignees) {
          if (issue.assignees.some((a) => a.login === login)) continue;
          issue.assignees.push({ login, type: "User" });
          this.#record("issue.assign", repo, { number: issue.number, assignee: login, by: app.login });
          await this.#webhook("issues", { action: "assigned", assignee: { login }, issue: this.#issuePayload(repo, issue), sender: app, repository: this.#repoPayload(repo) });
        }
        return { status: 201, body: this.#issuePayload(repo, issue) };
      }))
      .on("DELETE", "/repos/:owner/:repo/issues/:number/assignees", write(async (request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const issue = this.#issue(repo, Number(p.number));
        const { assignees } = request.json<{ assignees: string[] }>();
        issue.assignees = (issue.assignees ?? []).filter((a) => !assignees.includes(a.login));
        this.#record("issue.unassign", repo, { number: issue.number, assignees, by: app.login });
        await this.#webhook("issues", { action: "unassigned", issue: this.#issuePayload(repo, issue), sender: app, repository: this.#repoPayload(repo) });
        return { status: 200, body: this.#issuePayload(repo, issue) };
      }))
      .on("POST", "/repos/:owner/:repo/pulls/:number/requested_reviewers", write(async (request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const pr = this.#issue(repo, Number(p.number));
        if (pr.pull_request === undefined) return { status: 404, body: { message: "Not Found" } };
        const { reviewers } = request.json<{ reviewers: string[] }>();
        // 本物の GitHub と同じく、App の bot にはレビューを頼めない。collaborator でない相手は 422 で断る。
        if (reviewers.some((reviewer) => reviewer.endsWith("[bot]"))) return { status: 422, body: { message: "Reviews may only be requested from collaborators." } };
        pr.pull_request.requested = [...new Set([...(pr.pull_request.requested ?? []), ...reviewers])];
        for (const reviewer of reviewers) {
          this.#record("pull_request.review_requested", repo, { number: pr.number, reviewer, by: app.login });
          await this.#webhook("pull_request", { action: "review_requested", requested_reviewer: { login: reviewer }, pull_request: { number: pr.number, title: pr.title, user: pr.user, head: { sha: pr.pull_request.head_sha, ref: pr.pull_request.head } }, sender: app, repository: this.#repoPayload(repo) });
        }
        return { status: 201, body: { number: pr.number } };
      }))
      .on("GET", "/repos/:owner/:repo/pulls/:number/reviews", write((_r, p) => {
        const pr = this.#issue(`${p.owner}/${p.repo}`, Number(p.number));
        return { status: 200, body: (pr.pull_request?.reviews ?? []).map((r) => ({ id: r.id, user: r.user, state: r.state, body: r.body, commit_id: r.commit_id })) };
      }))
      .on("POST", "/repos/:owner/:repo/pulls/:number/reviews", write(async (request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const pr = this.#issue(repo, Number(p.number));
        if (pr.pull_request === undefined || pr.state !== "open") return { status: 422, body: { message: "Pull request is not open" } };
        const { event, body, commit_id } = request.json<{ event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body?: string; commit_id?: string }>();
        // 本物と同じく、自分の PR には approve も変更の依頼も付けられない。一つの App ですべての役割を動かすと、judge は builder と同じ名になる。
        if (event !== "COMMENT" && pr.user.login === app.login) {
          return { status: 422, body: { message: "Unprocessable Entity", errors: [event === "APPROVE" ? "Review Can not approve your own pull request" : "Review Can not request changes on your own pull request"] } };
        }
        const state = event === "APPROVE" ? "APPROVED" : event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED";
        const review = { id: this.#nextComment++, user: app, state, body: body ?? "", commit_id: commit_id ?? pr.pull_request.head_sha } as const;
        pr.pull_request.reviews = [...(pr.pull_request.reviews ?? []), review];
        pr.pull_request.requested = (pr.pull_request.requested ?? []).filter((r) => r !== app.login);
        this.#record("pull_request.review", repo, { number: pr.number, state, by: app.login, commit: review.commit_id });
        await this.#webhook("pull_request_review", { action: "submitted", review: { id: review.id, state: state.toLowerCase(), body: review.body, user: app, commit_id: review.commit_id }, pull_request: { number: pr.number, title: pr.title, body: pr.body, user: pr.user, head: { sha: pr.pull_request.head_sha, ref: pr.pull_request.head } }, sender: app, repository: this.#repoPayload(repo) });
        await this.#maybeMerge(repo, pr);
        return { status: 200, body: { id: review.id, state } };
      }))
      .on("POST", "/repos/:owner/:repo/statuses/:sha", write(async (request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const { state, context } = request.json<{ state: string; context: string }>();
        const writer = this.#options.statusWriters?.[context];
        if (writer !== undefined && writer !== app.login) return { status: 403, body: { message: `${app.login} may not set ${context}` } };
        const key = `${repo}@${p.sha}`;
        this.#statuses.set(key, { ...(this.#statuses.get(key) ?? {}), [context]: state });
        this.#record("status", repo, { sha: p.sha, context, state, by: app.login });
        // status がそろったら、本物の ruleset と同じく auto-merge の PR を merge する。
        for (const pr of this.issues(repo)) if (pr.pull_request?.head_sha === p.sha) await this.#maybeMerge(repo, pr);
        return { status: 201, body: { state, context } };
      }))
      .on("POST", "/graphql", write(async (request, _p, app) => {
        // 本物と同じく、auto-merge は GraphQL の enablePullRequestAutoMerge だけで付けられる。PR の node_id で名指す。
        const { query, variables } = request.json<{ query: string; variables?: { id?: string; owner?: string; name?: string; number?: number } }>();
        if (query.includes("reviews(first")) {
          const found = this.#issues.get(`${variables?.owner}/${variables?.name}`)?.find((i) => i.number === variables?.number);
          const nodes = (found?.pull_request?.reviews ?? []).map((r) => ({ databaseId: r.id, lastEditedAt: r.editedBy === undefined ? null : "2026-01-02T00:00:00Z", author: { login: r.user.login }, editor: r.editedBy === undefined ? null : { login: r.editedBy }, userContentEdits: { nodes: [...(r.editors ?? [])].reverse().map((login) => ({ editor: { login } })) } }));
          return { status: 200, body: { data: { repository: { pullRequest: found?.pull_request === undefined ? null : { reviews: { nodes } } } } } };
        }
        if (query.includes("issueOrPullRequest")) {
          const found = this.#issues.get(`${variables?.owner}/${variables?.name}`)?.find((i) => i.number === variables?.number);
          const node =
            found === undefined
              ? null
              : {
                  lastEditedAt: found.editedBy === undefined ? null : "2026-01-02T00:00:00Z",
                  editor: found.editedBy === undefined ? null : { login: found.editedBy },
                  userContentEdits: { nodes: [...(found.editors ?? [])].reverse().map((login) => ({ editor: { login } })) },
                  timelineItems: { nodes: (found.renamers ?? (found.renamedBy === undefined ? [] : [found.renamedBy])).map((login) => ({ actor: { login } })) },
                };
          return { status: 200, body: { data: { repository: { issueOrPullRequest: node } } } };
        }
        if (!query.includes("enablePullRequestAutoMerge")) return { status: 200, body: { errors: [{ message: "unsupported query" }] } };
        const match = /^PR_(.+)_(\d+)$/.exec(variables?.id ?? "");
        if (match === null) return { status: 200, body: { errors: [{ message: "Could not resolve to a node" }] } };
        const repo = match[1]!.replace("__", "/");
        const pr = this.#issue(repo, Number(match[2]));
        if (pr.pull_request === undefined || pr.state !== "open") return { status: 422, body: { message: "Pull request is not open" } };
        pr.pull_request.autoMerge = true;
        this.#record("pull_request.auto_merge", repo, { number: pr.number, by: app.login });
        await this.#maybeMerge(repo, pr);
        return { status: 200, body: { data: { enablePullRequestAutoMerge: { pullRequest: { number: pr.number } } } } };
      }))
      .on("PATCH", "/repos/:owner/:repo/issues/comments/:id", write((request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const comment = (this.#issues.get(repo) ?? []).flatMap((i) => i.comments).find((c) => c.id === Number(p.id));
        if (comment === undefined) return { status: 404, body: { message: "Not Found" } };
        // App は自分のコメントだけを書き換えられる。本物では書き込める人もほかの人のコメントを書き換えられるが、formica は使わない。
        if (comment.user.login !== app.login) return { status: 403, body: { message: "Resource not accessible by integration" } };
        comment.body = request.json<{ body: string }>().body;
        comment.edited = true;
        this.#record("issue.comment.edit", repo, { id: comment.id });
        return { status: 200, body: { id: comment.id } };
      }))
      .on("POST", "/repos/:owner/:repo/issues/:number/comments", write(async (request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const { body } = request.json<{ body: string }>();
        const comment = { id: this.#nextComment++, body, user: app };
        const issue = this.#issue(repo, Number(p.number));
        issue.comments.push(comment);
        this.#record("issue.comment", repo, { number: Number(p.number), body });
        // 役割どうしもコメントの通知で互いの動きを知るので、App のコメントも webhook で知らせる。
        await this.#webhook("issue_comment", { action: "created", issue: this.#issuePayload(repo, issue), comment, sender: app, repository: this.#repoPayload(repo) });
        return { status: 201, body: { id: comment.id } };
      }))
      .on("POST", "/repos/:owner/:repo/issues", write(async (request, p, app) => {
        const repo = `${p.owner}/${p.repo}`;
        const { title, body } = request.json<{ title: string; body: string }>();
        const number = this.#nextNumber(repo);
        const issue: Issue = { number, title, body, user: app, labels: [], state: "open", comments: [] };
        this.#issues.get(repo)!.push(issue);
        this.#record("issue.create", repo, { number, title });
        await this.#webhook("issues", { action: "opened", issue: this.#issuePayload(repo, issue), sender: app, repository: this.#repoPayload(repo) });
        return { status: 201, body: { number, html_url: `http://mock-github/${repo}/issues/${number}` } };
      }))
      .on("GET", "/repos/:owner/:repo/git/ref/heads/:branch", write((_r, p) => ({
        status: 200,
        body: { object: { sha: this.head(`${p.owner}/${p.repo}`, p.branch!) } },
      })))
      .on("GET", "/_mock/recorded", (request) => (authorized(request.headers, adminToken) ? { status: 200, body: this.recorded } : unauthorized))
      .on("POST", "/_mock/issues", async (request) => {
        if (!authorized(request.headers, adminToken)) return unauthorized;
        // number を渡すと、その番号で開く。mock を初めからにしたあと、formica が前に覚えた番号を避けて開き直すため。
        const { repo, title, body, user, number } = request.json<{ repo: string; title: string; body: string; user: string; number?: number }>();
        return { status: 201, body: { number: await this.openIssue(repo, { title, body, user, ...(typeof number === "number" ? { number } : {}) }) } };
      })
      // 人が GitHub で書くコメントと、人が閉じる Issue。動いている formica に、人の答えと判断を渡す。
      .on("POST", "/_mock/issues/:number/comments", async (request, p) => {
        if (!authorized(request.headers, adminToken)) return unauthorized;
        const { repo, body, user } = request.json<{ repo: string; body: string; user: string }>();
        await this.comment(repo, Number(p.number), body, user);
        return { status: 201 };
      })
      .on("POST", "/_mock/issues/:number/close", async (request, p) => {
        if (!authorized(request.headers, adminToken)) return unauthorized;
        const { repo, user } = request.json<{ repo: string; user: string }>();
        await this.closeIssue(repo, Number(p.number), user);
        return { status: 201 };
      })
      .on("POST", "/_mock/issues/:number/labels", async (request, p) => {
        if (!authorized(request.headers, adminToken)) return unauthorized;
        const { repo, label, by } = request.json<{ repo: string; label: string; by: string }>();
        await this.label(repo, Number(p.number), label, by);
        return { status: 201 };
      });
    this.#server = await router.listen(port, host);
    return this.#server;
  }

  #squash(repo: string, pr: Issue): string {
    const bare = this.#repoPath(repo);
    const work = mkdtempSync(join(tmpdir(), "mock-merge-"));
    try {
      git(work, "clone", "-q", bare, ".");
      git(work, "checkout", "-q", pr.pull_request!.base);
      // CI が通ったと知らせた commit を merge する。branch の先は確かめたあとに push で動いていることがある。
      git(work, "merge", "-q", "--squash", pr.pull_request!.head_sha);
      git(work, "commit", "-qm", `${pr.title} (#${pr.number})`);
      git(work, "push", "-q", "origin", pr.pull_request!.base);
      pr.state = "closed";
      pr.pull_request!.merged = true;
      return git(work, "rev-parse", "HEAD");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  /** git の smart HTTP。clone と fetch も、push と同じくトークンを求める。private なリポジトリと同じ扱い。 */
  #git(request: IncomingMessage, response: ServerResponse): boolean {
    const url = new URL(request.url ?? "/", "http://mock");
    if (!/^\/[\w.-]+\/[\w.-]+\.git\//.test(url.pathname)) return false;
    const caller = this.#caller(request.headers);
    if (caller === undefined) {
      response.writeHead(401, { "www-authenticate": 'Basic realm="mock-github"' }).end();
      return true;
    }
    const backend = join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git-http-backend");
    const child = spawn(backend, [], {
      env: {
        GIT_PROJECT_ROOT: this.#root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method ?? "GET",
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        REMOTE_USER: caller.login,
        REMOTE_ADDR: "127.0.0.1",
        PATH: process.env.PATH ?? "",
      },
    });
    request.pipe(child.stdin);
    let header = Buffer.alloc(0);
    let headersDone = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (headersDone) {
        response.write(chunk);
        return;
      }
      header = Buffer.concat([header, chunk]);
      const end = header.indexOf("\r\n\r\n");
      if (end < 0) return;
      headersDone = true;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of header.subarray(0, end).toString().split("\r\n")) {
        const [key, ...rest] = line.split(":");
        const value = rest.join(":").trim();
        if (key!.toLowerCase() === "status") status = Number(value.split(" ")[0]);
        else headers[key!] = value;
      }
      response.writeHead(status, headers);
      response.write(header.subarray(end + 4));
    });
    child.on("close", () => {
      response.end();
      // 開いている PR の branch に push されたら、本物の GitHub と同じく PR の head を進め、新しい commit の CI を流す。
      const pushed = /^\/([\w.-]+\/[\w.-]+)\.git\/git-receive-pack$/.exec(url.pathname)?.[1];
      if (pushed !== undefined) this.#afterPush(pushed, caller);
    });
    return true;
  }

  #afterPush(repo: string, by: User): void {
    for (const pr of this.issues(repo)) {
      if (pr.pull_request === undefined || pr.state !== "open" || pr.pull_request.merged) continue;
      let sha: string;
      try {
        sha = this.head(repo, pr.pull_request.head);
      } catch {
        continue;
      }
      if (sha === pr.pull_request.head_sha) continue;
      pr.pull_request.head_sha = sha;
      void this.#webhook("pull_request", { action: "synchronize", pull_request: { number: pr.number, title: pr.title, user: pr.user, head: { sha, ref: pr.pull_request.head } }, sender: by, repository: this.#repoPayload(repo) });
      void this.#ci(repo, pr.number, sha);
    }
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => (this.#server === undefined ? resolve() : this.#server.close(() => resolve())));
    if (this.#options.stateDir === undefined) {
      rmSync(this.#root, { recursive: true, force: true });
      return;
    }
    clearTimeout(this.#saving);
    this.#saving = undefined;
    this.#writeState(this.#options.stateDir);
  }
}
