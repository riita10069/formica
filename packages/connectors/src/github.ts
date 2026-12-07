import type { Actor, FormicaEvent } from "@formica/core";

const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_SERVER_ERROR_RETRIES = 3;

/**
 * GitHub が rate limit で断った応答なら、送り直すまで待つ時間を返す。429 と、残りが 0 の 403 と、retry-after の付いた 403 を
 * rate limit として扱い、retry-after か x-ratelimit-reset に従う。待つのは一分までにする。rate limit でなければ undefined。
 */
export function rateLimitWaitMs(response: Pick<Response, "status" | "headers">, now: number): number | undefined {
  const limited = response.status === 429 || (response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.get("retry-after") !== null));
  if (!limited) return undefined;
  const after = Number(response.headers.get("retry-after"));
  if (Number.isFinite(after) && after > 0) return Math.min(after * 1000, 60_000);
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) return Math.min(Math.max(reset * 1000 - now, 1_000), 60_000);
  // 秒数が無ければ、GitHub の勧めどおり一分待つ。
  return 60_000;
}

/**
 * Link の頭の next の頁の、base URL から先の path。base URL の外を指す next は追わない。トークンを付けて送るので、ほかの
 * 宛先に送らない。
 */
export function nextPage(link: string | null, baseUrl: string): string | undefined {
  const next = /<([^>]+)>;\s*rel="next"/.exec(link ?? "")?.[1];
  if (next === undefined || !next.startsWith(`${baseUrl}/`)) return undefined;
  return next.slice(baseUrl.length);
}

/**
 * GitHub の REST API のうち formica が使う範囲。base URL を変えれば mock-github にも本物にもつながり、
 * connector と役割のコードは変わらない。トークンは、役割ごとの Pod にだけつながる、その役割の App の Secret から読む。
 */
export class GitHubClient {
  readonly #baseUrl: string;
  readonly #token: () => Promise<string>;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #headers: () => Readonly<Record<string, string>>;

  /** headers は要求ごとに足す頭。harness は、どの session の要求かを認証の proxy に伝えるのに使う。 */
  constructor(options: { readonly baseUrl: string; readonly token: () => Promise<string>; readonly sleep?: (ms: number) => Promise<void>; readonly now?: () => number; readonly headers?: () => Readonly<Record<string, string>> }) {
    this.#baseUrl = options.baseUrl.replace(/\/$/, "");
    this.#token = options.token;
    this.#headers = options.headers ?? (() => ({}));
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = options.now ?? Date.now;
  }

  async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.#send<T>(method, path, body)).data;
  }

  /**
   * 頁を送って読む。GitHub が Link の頭の next で示す次の頁を、max 頁まで追う。complete は、最後の頁まで読めたか。読み切れない
   * ときに一覧を全部と読むと、載らなかったものを消えたと数えてしまう。Dependabot の alert の一覧は頁の番号でなく cursor で送るので、
   * 番号を数えずに Link を追う。
   */
  async #pages<T>(path: string, max = 10): Promise<{ readonly items: T[]; readonly complete: boolean }> {
    const items: T[] = [];
    let next: string | undefined = path;
    for (let page = 0; page < max && next !== undefined; page++) {
      const response: { data: T[]; link: string | null } = await this.#send<T[]>("GET", next);
      items.push(...response.data);
      next = nextPage(response.link, this.#baseUrl);
    }
    return { items, complete: next === undefined };
  }

  async #send<T>(method: string, path: string, body?: unknown): Promise<{ data: T; link: string | null }> {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: {
          ...this.#headers(),
          authorization: `Bearer ${await this.#token()}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "x-github-api-version": "2022-11-28",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      // GitHub の rate limit を守る。断られたら、GitHub が示す時間だけ待ってから送り直す。待つのは一度に一分まで、送り直すのは
      // 三度までにし、それでも断られれば誤りにして、役割の task の試し直しに任せる。
      const wait = attempt < MAX_RATE_LIMIT_RETRIES ? rateLimitWaitMs(response, this.#now()) : undefined;
      if (wait !== undefined) {
        await this.#sleep(wait);
        continue;
      }
      // GitHub の一時的な 502、503、504 は、読み取りに限って少し待って送り直す。Issue の一覧が一つの Issue の events の 502 で
      // まるごと落ち、triage の見回りが止まった (formica#11)。書き込みは二重にしないよう送り直さない。
      if ((response.status === 502 || response.status === 503 || response.status === 504) && method === "GET" && attempt < MAX_SERVER_ERROR_RETRIES) {
        await this.#sleep(1_000 * 2 ** attempt);
        continue;
      }
      if (!response.ok) throw new GitHubError(response.status, `${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
      return { data: (text === "" ? undefined : JSON.parse(text)) as T, link: response.headers.get("link") };
    }
  }

  createPullRequest(repo: string, pr: { title: string; head: string; base: string; body: string }) {
    return this.#request<{ number: number; node_id?: string; html_url: string; head: { sha: string } }>("POST", `/repos/${repo}/pulls`, pr);
  }

  /** PR の本文を書き換える。builder は push するたびに、plan の進み具合と試し方を今の head に合わせる。 */
  updatePullRequest(repo: string, number: number, pr: { body: string }) {
    return this.#request<{ number: number }>("PATCH", `/repos/${repo}/pulls/${number}`, pr);
  }

  getPullRequest(repo: string, number: number) {
    return this.#request<{ number: number; node_id?: string; title?: string; body?: string | null; user?: { login?: string } | null; state: string; merged: boolean; head: { sha: string; ref: string }; requested_reviewers?: { login: string }[]; auto_merge?: unknown; mergeable?: boolean | null }>(
      "GET",
      `/repos/${repo}/pulls/${number}`,
    );
  }

  /** branch の PR。state を all にすると閉じた PR も返す。builder が PR を出し直しても、同じ branch の PR をすべて数えられる。 */
  listPullRequests(repo: string, head: string, state: "open" | "all" = "open") {
    return this.#request<{ number: number; html_url: string; head: { sha: string }; user?: { login?: string } | null }[]>(
      "GET",
      `/repos/${repo}/pulls?state=${state}&head=${encodeURIComponent(head)}&per_page=100`,
    );
  }

  mergePullRequest(repo: string, number: number, sha: string) {
    return this.#request<{ merged: boolean; sha: string }>("PUT", `/repos/${repo}/pulls/${number}/merge`, {
      sha,
      merge_method: "squash",
    });
  }

  /** PR が変える file の path。GitHub が base と head から数えたもの。 */
  async pullRequestFiles(repo: string, number: number): Promise<string[]> {
    const out: string[] = [];
    for (let page = 1; page <= 30; page++) {
      const files = await this.#request<{ filename: string; previous_filename?: string }[]>("GET", `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
      for (const f of files) out.push(f.filename, ...(f.previous_filename === undefined ? [] : [f.previous_filename]));
      if (files.length < 100) return out;
    }
    throw new Error(`The pull request ${repo}#${number} changes too many files to check`);
  }

  /** commit の check run。GitHub Actions は job ごとに一つ作る。 */
  checkRuns(repo: string, sha: string) {
    return this.#request<{
      check_runs: {
        id: number;
        name: string;
        status: string;
        conclusion: string | null;
        started_at?: string | null;
        completed_at?: string | null;
        app?: { slug: string } | null;
        output?: { title?: string | null; summary?: string | null; text?: string | null };
      }[];
    }>("GET", `/repos/${repo}/commits/${sha}/check-runs?per_page=100`);
  }

  /** commit で走った workflow の run。読むには App に actions の読み取りが要る。 */
  workflowRuns(repo: string, sha: string) {
    return this.#request<{ workflow_runs: WorkflowRun[] }>("GET", `/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`);
  }

  /** check suite から始まった workflow の run。check suite の webhook は何で走ったかを載せないので、run の event で確かめる。 */
  workflowRunsOfSuite(repo: string, checkSuite: number) {
    return this.#request<{ workflow_runs: WorkflowRun[] }>("GET", `/repos/${repo}/actions/runs?check_suite_id=${checkSuite}&per_page=20`);
  }

  /** run が残した artifact。 */
  runArtifacts(repo: string, runId: number) {
    return this.#request<{ artifacts: { name: string; size_in_bytes: number; expired: boolean }[] }>("GET", `/repos/${repo}/actions/runs/${runId}/artifacts?per_page=50`);
  }

  /** Actions の job の log。GitHub は log の置き場に転送するので、そのまま追って文字列で返す。 */
  async jobLog(repo: string, jobId: number): Promise<string> {
    const response = await fetch(`${this.#baseUrl}/repos/${repo}/actions/jobs/${jobId}/logs`, {
      headers: { ...this.#headers(), authorization: `Bearer ${await this.#token()}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    });
    const text = await response.text();
    if (!response.ok) throw new GitHubError(response.status, `GET job ${jobId} logs: ${response.status} ${text.slice(0, 200)}`);
    return text;
  }

  /** base から head への比べ。status が identical か behind なら、base は head の上にある。 */
  compareCommits(repo: string, base: string, head: string) {
    return this.#request<{ status: "identical" | "ahead" | "behind" | "diverged"; ahead_by: number; behind_by: number }>("GET", `/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);
  }

  /** リポジトリの既定のブランチの名前。 */
  async defaultBranch(repo: string): Promise<string> {
    return (await this.repository(repo)).default_branch;
  }

  /** リポジトリの既定のブランチと、誰が読めるか。visibility は public、private、internal。 */
  repository(repo: string) {
    return this.#request<{ default_branch: string; private?: boolean; visibility?: string }>("GET", `/repos/${repo}`);
  }

  /** branch の上の最近の commit。障害の始まりと突き合わせる。 */
  recentCommits(repo: string, branch: string, count = 20) {
    return this.#request<{ sha: string; commit: { message: string; author?: { date?: string } | null; committer?: { date?: string } | null }; author?: { login?: string } | null }[]>(
      "GET",
      `/repos/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=${Math.min(100, count)}`,
    );
  }

  /** Dependabot の alert。読むには App に Dependabot alerts の読み取りが要る。 */
  dependabotAlert(repo: string, number: number) {
    return this.#request<Record<string, unknown>>("GET", `/repos/${repo}/dependabot/alerts/${number}`);
  }

  /** 開いている Dependabot の alert。見回りで、webhook を取りこぼした alert を拾う。 */
  openDependabotAlerts(repo: string) {
    return this.#pages<{ number: number; state: string; security_advisory?: { severity?: string }; dependency?: { package?: { ecosystem?: string; name?: string } } }>(`/repos/${repo}/dependabot/alerts?state=open&per_page=100`);
  }

  /** code scanning の alert。読むには App に code scanning alerts の読み取りが要る。 */
  codeScanningAlert(repo: string, number: number) {
    return this.#request<Record<string, unknown>>("GET", `/repos/${repo}/code-scanning/alerts/${number}`);
  }

  /** 既定のブランチで開いている code scanning の alert。 */
  openCodeScanningAlerts(repo: string, ref: string) {
    return this.#pages<{ number: number; state: string; rule?: { security_severity_level?: string | null } }>(`/repos/${repo}/code-scanning/alerts?state=open&ref=${encodeURIComponent(`refs/heads/${ref}`)}&per_page=100`);
  }

  /** 開いている PR。見回りで、Dependabot の PR を拾う。 */
  openPullRequests(repo: string) {
    return this.#pages<{ number: number; title: string; user?: { login?: string; type?: string } | null; head: { sha: string; ref: string; repo?: { full_name?: string } | null } }>(`/repos/${repo}/pulls?state=open&per_page=100`);
  }

  /** commit の check suite。GitHub Actions は workflow ごとに一つ作るので、CI の結果は全部を見て決める。 */
  checkSuites(repo: string, sha: string) {
    return this.#request<{ check_suites: { id?: number; head_branch?: string | null; app: { slug: string } | null; status: string; conclusion: string | null }[] }>(
      "GET",
      `/repos/${repo}/commits/${sha}/check-suites?per_page=100`,
    );
  }

  createIssueComment(repo: string, issue: number, body: string) {
    return this.#request<{ id: number }>("POST", `/repos/${repo}/issues/${issue}/comments`, { body });
  }

  /** 自分のコメントを書き換える。GitHub は書き換えに通知を出さない。 */
  updateIssueComment(repo: string, id: number, body: string) {
    return this.#request<{ id: number }>("PATCH", `/repos/${repo}/issues/comments/${id}`, { body });
  }

  /** Issue と PR のコメント。やり直したときに、もう書いたコメントを本文の印で探すのに使う。 */
  async issueComments(repo: string, issue: number): Promise<{ id: number; body: string; login: string; edited: boolean; createdAt?: string }[]> {
    const out: { id: number; body: string; login: string; edited: boolean; createdAt?: string }[] = [];
    for (let page = 1; page <= 30; page++) {
      const comments = await this.#request<{ id: number; body?: string; user?: { login?: string } | null; created_at?: string; updated_at?: string }[]>(
        "GET",
        `/repos/${repo}/issues/${issue}/comments?per_page=100&page=${page}`,
      );
      // 書き換えたコメントは、書き換えた人が REST に載らない。作者の言葉として渡さないよう、書き換えたかどうかを返す。
      out.push(...comments.map((c) => ({ id: c.id, body: c.body ?? "", login: c.user?.login ?? "", edited: c.updated_at !== undefined && c.updated_at !== c.created_at, ...(c.created_at === undefined ? {} : { createdAt: c.created_at }) })));
      if (comments.length < 100) return out;
    }
    throw new Error(`${repo}#${issue} has too many comments to check`);
  }

  /** 新しい順の Issue の一頁。やり直したときに、いま立てたばかりの Issue を本文の印で探すのに使う。 */
  recentIssues(repo: string) {
    return this.#request<{ number: number; state?: string; body?: string | null; user?: { login?: string } | null }[]>("GET", `/repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=100`);
  }

  /** CODEOWNERS の誤り。GitHub は誤りのある行の持ち主を数えない。読めなければ空の一覧を返す。 */
  async codeownersErrors(repo: string, ref: string): Promise<readonly { readonly line: number; readonly path: string; readonly kind: string }[]> {
    try {
      return (await this.#request<{ errors?: { line: number; path: string; kind: string }[] }>("GET", `/repos/${repo}/codeowners/errors?ref=${encodeURIComponent(ref)}`)).errors ?? [];
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return [];
      throw error;
    }
  }

  /** リポジトリのファイルの中身。無ければ undefined。judge が既定の branch の CODEOWNERS を読むのに使う。 */
  async fileContent(repo: string, path: string, ref: string): Promise<string | undefined> {
    try {
      const file = await this.#request<{ content?: string; encoding?: string }>("GET", `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`);
      return file.content === undefined ? undefined : Buffer.from(file.content, (file.encoding ?? "base64") as BufferEncoding).toString("utf8");
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return undefined;
      throw error;
    }
  }

  createIssue(repo: string, issue: { title: string; body: string }) {
    return this.#request<{ number: number; html_url: string }>("POST", `/repos/${repo}/issues`, issue);
  }

  // ---- 役割が GitHub の上で協働するための読み書き ----

  getIssue(repo: string, number: number) {
    return this.#request<GitHubIssue>("GET", `/repos/${repo}/issues/${number}`);
  }

  /** Issue と PR の一覧。labels はすべてを持つものに絞る。新しい順に、頁を送って読む。 */
  async listIssues(repo: string, options: { readonly state?: "open" | "closed" | "all"; readonly labels?: readonly string[]; readonly pages?: number } = {}): Promise<GitHubIssue[]> {
    const out: GitHubIssue[] = [];
    const labels = options.labels === undefined || options.labels.length === 0 ? "" : `&labels=${encodeURIComponent(options.labels.join(","))}`;
    for (let page = 1; page <= (options.pages ?? 5); page++) {
      const batch = await this.#request<GitHubIssue[]>("GET", `/repos/${repo}/issues?state=${options.state ?? "open"}&sort=created&direction=desc&per_page=100&page=${page}${labels}`);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  addLabels(repo: string, number: number, labels: readonly string[]) {
    return this.#request<unknown>("POST", `/repos/${repo}/issues/${number}/labels`, { labels });
  }

  async removeLabel(repo: string, number: number, label: string): Promise<void> {
    try {
      await this.#request<unknown>("DELETE", `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`);
    } catch (error) {
      // 付いていないラベルを外そうとしたのは、外れた状態にしたいので成功とみなす。
      if (!(error instanceof GitHubError && error.status === 404)) throw error;
    }
  }

  /**
   * Issue を持つ印のラベルを付ける。GitHub は App の bot を Issue に割り当てられず、黙って捨てるか 403 を返すので、builder は
   * 割り当てではなくラベルで Issue を持つ。ラベルの付け外しと違い、信頼ポリシーでは Issue を持つことと手放すこととして確かめる。
   */
  async holdIssue(repo: string, number: number, label: string): Promise<void> {
    await this.addLabels(repo, number, [label]);
  }

  /** Issue を持つ印のラベルを外す。付いていなければ何もしない。 */
  releaseIssue(repo: string, number: number, label: string): Promise<void> {
    return this.removeLabel(repo, number, label);
  }

  addAssignees(repo: string, number: number, assignees: readonly string[]) {
    return this.#request<GitHubIssue>("POST", `/repos/${repo}/issues/${number}/assignees`, { assignees });
  }

  removeAssignees(repo: string, number: number, assignees: readonly string[]) {
    return this.#request<GitHubIssue>("DELETE", `/repos/${repo}/issues/${number}/assignees`, { assignees });
  }

  requestReviewers(repo: string, number: number, reviewers: readonly string[]) {
    return this.#request<unknown>("POST", `/repos/${repo}/pulls/${number}/requested_reviewers`, { reviewers });
  }

  /**
   * PR のレビュー。REST はレビューの本文を書き換えた人を返さないので、GraphQL の editor から、作者のほかの人が書き換えたかを
   * edited に入れる。作者のほかの人が書き換えたレビューは、作者の言葉として渡さない。
   */
  async listReviews(repo: string, number: number): Promise<GitHubReview[]> {
    // 百件を越えるレビューも最後まで読む。レビューは古い順に返り、誰でも付けられるので、一頁で止めると judge は自分の新しい
    // レビューを見失い、同じ head を何度も採点し、講評の回数も数え損ねる。
    const reviews: GitHubReview[] = [];
    for (let page = 1; ; page++) {
      if (page > 30) throw new Error(`${repo}#${number} has too many reviews to check`);
      const batch = await this.#request<GitHubReview[]>("GET", `/repos/${repo}/pulls/${number}/reviews?per_page=100&page=${page}`);
      reviews.push(...batch);
      if (batch.length < 100) break;
    }
    if (reviews.length === 0) return reviews;
    const [owner, name] = repo.split("/");
    type Node = {
      databaseId?: number;
      lastEditedAt?: string | null;
      author?: { login?: string } | null;
      editor?: { login?: string } | null;
      userContentEdits?: { totalCount?: number; nodes?: ({ editor?: { login?: string } | null } | null)[] };
    };
    type Page = { nodes?: (Node | null)[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } };
    const nodes: (Node | null)[] = [];
    let after: string | null = null;
    for (let page = 0; page < 30; page++) {
      const result: { data?: { repository?: { pullRequest?: { reviews?: Page } | null } | null }; errors?: { message: string }[] } = await this.#request("POST", "/graphql", {
        query: "query($owner: String!, $name: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviews(first: 100, after: $after) { nodes { databaseId lastEditedAt author { login } editor { login } userContentEdits(first: 100) { totalCount nodes { editor { login } } } } pageInfo { hasNextPage endCursor } } } } }",
        variables: { owner, name, number, after },
      });
      if (result.errors !== undefined && result.errors.length > 0) throw new Error(`review edits: ${result.errors.map((e) => e.message).join("; ")}`);
      const found = result.data?.repository?.pullRequest?.reviews;
      nodes.push(...(found?.nodes ?? []));
      if (found?.pageInfo?.hasNextPage !== true || found.pageInfo.endCursor === undefined || found.pageInfo.endCursor === null) break;
      after = found.pageInfo.endCursor;
    }
    const edits = new Map(nodes.flatMap((n) => (n?.databaseId === undefined ? [] : [[n.databaseId, n] as const])));
    return reviews.map((r) => {
      const node = edits.get(r.id);
      // GraphQL に載らないレビューは、書き換えを確かめられないので、書き換えたものとして扱う。editor は最後に書き換えた人しか
      // 返さないので、contentEdits と同じく書き換えた人をすべて見る。信頼しない人が書き足したあとで作者が誤字を直しても、作者の
      // 言葉として渡さない。消したアカウントの書き換えは空の login として数え、読み切れないほど多ければ書き換えたものとして扱う。
      if (node === undefined) return { ...r, edited: true };
      if (node.lastEditedAt === null || node.lastEditedAt === undefined) return { ...r, edited: false };
      const editors = new Set((node.userContentEdits?.nodes ?? []).map((n) => n?.editor?.login ?? ""));
      if (node.editor !== undefined) editors.add(node.editor?.login ?? "");
      const author = node.author?.login;
      const edited = (node.userContentEdits?.totalCount ?? 0) > 100 || [...editors].some((login) => login !== author);
      return { ...r, edited };
    });
  }

  /** PR にレビューを付ける。commit_id を渡すと、その commit へのレビューになる。 */
  createReview(repo: string, number: number, review: { readonly event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; readonly body: string; readonly commitId: string }) {
    return this.#request<{ id: number; state: string }>("POST", `/repos/${repo}/pulls/${number}/reviews`, { event: review.event, body: review.body, commit_id: review.commitId });
  }

  /** auto-merge を付ける。REST には無く、GraphQL の enablePullRequestAutoMerge で PR の node_id を名指す。 */
  async enableAutoMerge(nodeId: string): Promise<void> {
    const result = await this.#request<{ errors?: { message: string }[] }>("POST", "/graphql", {
      query: "mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { pullRequest { number } } }",
      variables: { id: nodeId },
    });
    if (result.errors !== undefined && result.errors.length > 0) throw new Error(`auto-merge: ${result.errors.map((e) => e.message).join("; ")}`);
  }

  /**
   * Issue か PR の本文を最後に書き換えた人と、題を最後に変えた人。REST はどちらも返さないので GraphQL で読む。信頼する人の
   * Issue を、書き込めるだけの協力者が書き換えたものを、作者の言葉として渡さないために使う。
   */
  async contentEdits(repo: string, number: number): Promise<{ bodyEdited: boolean; bodyEditor?: string; titleRenamedBy?: string }> {
    const [owner, name] = repo.split("/");
    type Node = {
      lastEditedAt?: string | null;
      editor?: { login?: string } | null;
      userContentEdits?: { totalCount?: number; nodes?: ({ editor?: { login?: string } | null } | null)[] };
      timelineItems?: { totalCount?: number; nodes?: ({ actor?: { login?: string } | null } | null)[] };
    };
    const result = await this.#request<{ data?: { repository?: { issueOrPullRequest?: Node | null } | null }; errors?: { message: string }[] }>("POST", "/graphql", {
      query:
        "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issueOrPullRequest(number: $number) { " +
        "... on Issue { lastEditedAt editor { login } userContentEdits(first: 100) { totalCount nodes { editor { login } } } timelineItems(itemTypes: [RENAMED_TITLE_EVENT], first: 100) { totalCount nodes { ... on RenamedTitleEvent { actor { login } } } } } " +
        "... on PullRequest { lastEditedAt editor { login } userContentEdits(first: 100) { totalCount nodes { editor { login } } } timelineItems(itemTypes: [RENAMED_TITLE_EVENT], first: 100) { totalCount nodes { ... on RenamedTitleEvent { actor { login } } } } } } } }",
      variables: { owner, name, number },
    });
    if (result.errors !== undefined && result.errors.length > 0) throw new Error(`content edits: ${result.errors.map((e) => e.message).join("; ")}`);
    const node = result.data?.repository?.issueOrPullRequest;
    if (node === undefined || node === null) throw new Error(`${repo}#${number} was not found`);
    const edited = node.lastEditedAt !== null && node.lastEditedAt !== undefined;
    // 題も本文と同じく、変えた人をすべて見る。二人以上なら変えた人を空にし、作者と一致しない側に倒す。読み切れないほど多ければ
    // 読み落とした人がいるかもしれないので、同じく空にする。
    const renamers = new Set((node.timelineItems?.nodes ?? []).map((n) => n?.actor?.login ?? ""));
    const renamed = (node.timelineItems?.nodes ?? []).length === 0 ? undefined : renamers.size > 1 || (node.timelineItems?.totalCount ?? 0) > 100 ? "" : [...renamers][0]!;
    // editor は最後に書き換えた人しか返さない。信頼しない人が文を足したあとで作者が誤字を直すと、作者が書き換えたように見える。
    // 書き換えた人をすべて見て、二人以上なら書き換えた人を空にし、作者と一致しない側に倒す。
    // 消したアカウントの書き換えは editor が null になる。読み飛ばすと、ほかの人の書き足しのあとで作者が直したときに作者だけが
    // 残るので、題と同じく空の login として数え、作者と一致しない側に倒す。
    const editors = new Set((node.userContentEdits?.nodes ?? []).map((n) => n?.editor?.login ?? ""));
    if (node.editor?.login !== undefined) editors.add(node.editor.login);
    const bodyEditor = editors.size > 1 || (node.userContentEdits?.totalCount ?? 0) > 100 ? "" : node.editor?.login;
    return {
      bodyEdited: edited,
      ...(edited && bodyEditor !== undefined ? { bodyEditor } : {}),
      // 題を変えた人が分からないときも、変えられたことは残す。空の login は作者と一致しないので、題を渡さない側に倒れる。
      ...(renamed === undefined ? {} : { titleRenamedBy: renamed }),
    };
  }

  /** commit に status を付ける。採点する Job が、Meta の候補を採るかの決定を ruleset の条件として残すのに使う。 */
  createStatus(repo: string, sha: string, status: { readonly state: "success" | "failure" | "pending" | "error"; readonly context: string; readonly description: string }) {
    return this.#request<unknown>("POST", `/repos/${repo}/statuses/${sha}`, { state: status.state, context: status.context, description: status.description.slice(0, 140) });
  }

  /**
   * ラベルごとに、最後にそのラベルを付けた人の login。Issue の events から読む。役割は、合図のラベルを決まった役割の App が
   * 付けたかを確かめるのに使う。ラベルは、Issue に書き込める人なら誰でも付けられるから。
   */
  async labelers(repo: string, issue: number): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (let page = 1; page <= 30; page++) {
      const events = await this.#request<{ event?: string; label?: { name?: string }; actor?: { login?: string } | null }[]>("GET", `/repos/${repo}/issues/${issue}/events?per_page=100&page=${page}`);
      for (const e of events) if (e.event === "labeled" && e.label?.name !== undefined) out[e.label.name] = e.actor?.login ?? "";
      if (events.length < 100) return out;
    }
    throw new Error(`${repo}#${issue} has too many events to check`);
  }

  /**
   * 最後に Issue を開き直した人の login。開き直したことが無ければ undefined。builder は、閉じた Issue を信頼しない人が開き直したときに
   * 作業を始め直さないために使う。Issue に書き込める人なら誰でも開き直せるから。
   */
  async reopenedBy(repo: string, issue: number): Promise<string | undefined> {
    let last: string | undefined;
    for (let page = 1; page <= 30; page++) {
      const events = await this.#request<{ event?: string; actor?: { login?: string } | null }[]>("GET", `/repos/${repo}/issues/${issue}/events?per_page=100&page=${page}`);
      for (const e of events) if (e.event === "reopened") last = e.actor?.login ?? "";
      if (events.length < 100) return last;
    }
    throw new Error(`${repo}#${issue} has too many events to check`);
  }

  /** Issue を開き直す。revert された PR の Issue は merge で閉じているので、作り直す前に開く。 */
  reopenIssue(repo: string, number: number) {
    return this.#request<unknown>("PATCH", `/repos/${repo}/issues/${number}`, { state: "open" });
  }

  getRef(repo: string, branch: string) {
    return this.#request<{ object: { sha: string } }>("GET", `/repos/${repo}/git/ref/heads/${branch}`);
  }
}

/** Issue と PR の一覧と取得で返る形のうち、役割が使う欄。 */
/** Actions の workflow の run。event は run を始めた出来事で、head_repository は run が読んだコードのリポジトリ。 */
export interface WorkflowRun {
  readonly id: number;
  readonly name?: string | null;
  readonly path?: string | null;
  readonly workflow_id?: number;
  readonly event?: string;
  readonly head_sha?: string;
  readonly head_branch?: string | null;
  readonly head_repository?: { readonly full_name?: string } | null;
  readonly check_suite_id?: number;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface GitHubIssue {
  readonly number: number;
  readonly title: string;
  readonly body?: string | null;
  readonly user?: { readonly login?: string; readonly type?: string } | null;
  readonly state: string;
  readonly labels: readonly { readonly name: string }[];
  readonly assignees?: readonly { readonly login: string }[];
  readonly comments?: number;
  readonly pull_request?: unknown;
}

export interface GitHubReview {
  readonly id: number;
  readonly user?: { readonly login?: string } | null;
  readonly state: string;
  readonly body?: string;
  readonly commit_id?: string;
  readonly submitted_at?: string;
  /** 作者のほかの人が本文を書き換えたか、書き換えを確かめられなかった。 */
  readonly edited?: boolean;
}

export class GitHubError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

type User = { login: string; type?: string };
const actorOf = (user: User | undefined): Actor =>
  user === undefined
    ? { kind: "system", name: "github" }
    : user.type === "Bot"
      ? { kind: "system", name: "github", ...(user.login === undefined ? {} : { login: user.login }) }
      : { kind: "person", github: user.login };

/**
 * GitHub の webhook をイベントにそろえる。id は delivery の ID から作るので、同じ配送の再送は同じイベントになる。
 * formica が使わない種類は undefined を返し、バスに入れない。
 */
const SECURITY_ACTIONS = ["created", "reopened", "reopened_by_user", "auto_reopened", "reintroduced", "appeared_in_branch"];

/**
 * security の alert をどのシステムとして名乗らせるか。github-security には修正と調査の候補を許すので、許可の外の人が書いた
 * ものから出た alert にその名を付けると、trust.md の決まりを回り道で破れる。undefined なら受けない。
 *
 * code scanning は、既定のブランチで見つかった alert だけを受ける。fork の PR の refs/pull/N/merge の alert は、PR を開いた人が
 * 書いたコードから出る。secret scanning は Issue や PR のコメントも調べ、そこには allowlist にない人も書ける。公開のリポジトリ
 * なら誰でも、非公開のリポジトリでも read の collaborator や internal のリポジトリの enterprise の人が書ける。ところが
 * secret_scanning_alert の webhook には見つかった場所が載らず、場所の載る secret_scanning_alert_location は二つ目からの場所に
 * しか届かない。そのため secret scanning はどのリポジトリでも github のシステムとして渡し、triage には種類と ID だけが届いて
 * 候補は作れない。GitHub が管理者に知らせる alert を見て、人が Issue を立てる。dependabot は既定のブランチの依存の記述から
 * 出るので、そのまま受ける。
 */
export function securityAlertSender(name: string, payload: Record<string, unknown>): "github-security" | "github" | undefined {
  const repository = payload.repository as { default_branch?: string } | undefined;
  if (name === "code_scanning_alert") {
    const alert = payload.alert as { most_recent_instance?: { ref?: string | null } } | undefined;
    // reopened_by_user の event は ref が空なので、alert の最後に見つかった場所の ref を見る。
    const ref = typeof payload.ref === "string" && payload.ref !== "" ? payload.ref : alert?.most_recent_instance?.ref;
    return repository?.default_branch !== undefined && ref === `refs/heads/${repository.default_branch}` ? "github-security" : undefined;
  }
  if (name === "secret_scanning_alert") return "github";
  return "github-security";
}

/**
 * security の alert の本文。severity、package か rule、何が悪いか、GitHub の alert の場所を書く。秘密を見つけた alert は、
 * 秘密の値を payload に載せないが、念のため種類と場所だけを書く。
 */
export function securityAlertBody(name: string, payload: Record<string, unknown>): string | undefined {
  const alert = payload.alert as Record<string, unknown> | undefined;
  if (alert === undefined) return undefined;
  const url = typeof alert.html_url === "string" ? alert.html_url : undefined;
  if (name === "secret_scanning_alert") {
    const type = [alert.secret_type_display_name, alert.secret_type].find((v): v is string => typeof v === "string") ?? "unknown";
    return [`GitHub found a leaked secret of type ${type}.`, ...(url === undefined ? [] : [`Alert: ${url}`])].join("\n");
  }
  if (name === "dependabot_alert") {
    const advisory = (alert.security_advisory ?? {}) as { summary?: string; severity?: string; ghsa_id?: string };
    const dependency = (alert.dependency ?? {}) as { package?: { name?: string; ecosystem?: string }; manifest_path?: string };
    const patched = ((alert.security_vulnerability ?? {}) as { first_patched_version?: { identifier?: string } | null }).first_patched_version?.identifier;
    return [
      `Dependabot: ${advisory.severity ?? "unknown"} severity in ${dependency.package?.ecosystem ?? "?"} package ${dependency.package?.name ?? "?"} (${dependency.manifest_path ?? "?"}).`,
      `${advisory.ghsa_id ?? ""} ${advisory.summary ?? ""}`.trim(),
      ...(patched === undefined ? [] : [`First patched version: ${patched}.`]),
      ...(url === undefined ? [] : [`Alert: ${url}`]),
    ].filter((line) => line !== "").join("\n");
  }
  // webhook の rule には、REST の alert にある security_severity_level が無く、rule の severity (none、note、warning、error) だけが
  // 載る。セキュリティの重要度と読み違えないよう、rule の severity と書く。
  const rule = (alert.rule ?? {}) as { id?: string; severity?: string | null; description?: string };
  const where = ((alert.most_recent_instance ?? {}) as { location?: { path?: string; start_line?: number } }).location;
  return [
    `Code scanning: rule ${rule.id ?? "?"} (rule severity ${rule.severity ?? "unknown"})${where?.path === undefined ? "" : ` at ${where.path}:${where.start_line ?? "?"}`}.`,
    rule.description ?? "",
    ...(url === undefined ? [] : [`Alert: ${url}`]),
  ].filter((line) => line !== "").join("\n");
}

/** Dependabot の bot の login。GitHub が持つ名で、ほかの人や App は名乗れない。 */
export const DEPENDABOT_LOGIN = "dependabot[bot]";

/**
 * Dependabot が同じリポジトリの branch から開いた PR なら、その題。fork の PR は、fork の持ち主が Dependabot を動かせるので受けない。
 * 本文には上流のリリースノートが入り、上流の誰でも書けるので渡さない。題は Dependabot が package と版から作る。
 */
export function dependabotPullRequest(payload: Record<string, unknown>): { readonly title: string; readonly incident: string } | undefined {
  const pr = payload.pull_request as { title?: string; user?: { login?: string; type?: string }; head?: { ref?: string; repo?: { full_name?: string } | null } } | undefined;
  const repo = (payload.repository as { full_name?: string } | undefined)?.full_name;
  if (pr?.user?.login !== DEPENDABOT_LOGIN || pr.user.type !== "Bot") return undefined;
  if (repo === undefined || pr.head?.repo?.full_name !== repo || pr.head.ref?.startsWith("dependabot/") !== true) return undefined;
  const title = (pr.title ?? "").slice(0, 200);
  return { title, incident: dependabotPrKey(repo, title, pr.head.ref) };
}

/**
 * CI の失敗として数える check suite と run の conclusion。cancelled は後の run に置き換えられたものなので数えない。action_required
 * は、fork の PR の workflow を人が承認するのを待っているだけで、落ちたのではない。
 */
export const CI_FAILURES: readonly string[] = ["failure", "timed_out", "startup_failure"];

/**
 * 既定のブランチの CI の失敗として数える、run を始めた出来事。issue_comment、issues、pull_request_target、schedule、
 * workflow_dispatch の run も head_branch を既定のブランチ、head_sha を既定のブランチの最新の commit にして走るので、コメントを
 * 書けるだけの人が、既定のブランチの CI が落ちたように見せられる。既定のブランチに入った変更で走るのは push と merge_group だけ。
 */
export const CI_TRIGGERS: readonly string[] = ["push", "merge_group"];

/**
 * 既定のブランチの check suite が落ちたなら、その commit と branch と check suite の ID。PR に結び付いた suite や、ほかの
 * branch、ほかのリポジトリのコードの suite は undefined。check suite の webhook は何で走ったかを載せないので、Actions の suite は
 * triage が Issue を立てる前に、check suite の workflow の run の event を GitHub で確かめる (verifyCiFailure)。
 */
export function defaultBranchFailure(payload: Record<string, unknown>): { readonly sha: string; readonly branch: string; readonly checkSuite?: number } | undefined {
  const suite = payload.check_suite as
    | { id?: number; conclusion?: string | null; head_sha?: string; head_branch?: string | null; pull_requests?: unknown[]; event?: string; head_repository?: { full_name?: string } | null }
    | undefined;
  const repository = payload.repository as { default_branch?: string; full_name?: string } | undefined;
  const branch = repository?.default_branch;
  if (suite === undefined || branch === undefined || suite.head_branch !== branch || typeof suite.head_sha !== "string") return undefined;
  if ((suite.pull_requests ?? []).length > 0 || !CI_FAILURES.includes(suite.conclusion ?? "")) return undefined;
  // 載っていれば、ここでも落とす。載らない webhook でも、triage が run を読んで確かめる。
  if (suite.event !== undefined && !CI_TRIGGERS.includes(suite.event)) return undefined;
  if (suite.head_repository != null && suite.head_repository.full_name !== repository?.full_name) return undefined;
  return { sha: suite.head_sha, branch, ...(typeof suite.id === "number" ? { checkSuite: suite.id } : {}) };
}

/** 既定のブランチの CI の障害の鍵。workflow (Actions のほかの App なら App) ごとに分け、関わりの無い落ちを一つにまとめない。 */
export const ciIncidentKey = (repo: string, branch: string, workflow: string): string => `ci:${repo}@${branch}:${workflow}`;

/**
 * Dependabot の PR の障害の鍵。PR の番号でなく ecosystem と package で決め、同じ package の上げを出し直した PR を一つの障害に
 * まとめる。package は題の Bump <name> from から読み、読めなければ branch の最後の部分から版を外して使う。どちらも Dependabot が
 * 作るが、package の名は上流が決めるので、鍵に使える文字だけを残す。
 */
export function dependabotPrKey(repo: string, title: string, ref: string): string {
  const parts = ref.split("/");
  const ecosystem = parts[1] ?? "?";
  const fromTitle = /^(?:Bump|Update) (\S+?)(?: requirement)? from /.exec(title)?.[1];
  const fromBranch = (parts.at(-1) ?? "").replace(/-v?\d[\w.+-]*$/, "");
  const name = (fromTitle ?? fromBranch).replace(/[^A-Za-z0-9@/._-]/g, "").slice(0, 120) || "?";
  return `dependabot-pr:${repo}#${ecosystem}/${name}`;
}

/** 既定のブランチの CI の失敗の本文。どの App の suite がどう落ちたかだけを書き、ログは triage が read_ci で読む。 */
export function ciFailureBody(payload: Record<string, unknown>): string | undefined {
  const failed = defaultBranchFailure(payload);
  if (failed === undefined) return undefined;
  const suite = payload.check_suite as { conclusion?: string; app?: { slug?: string }; url?: string };
  return `CI failed on the default branch ${failed.branch} at ${failed.sha}: the check suite of ${suite.app?.slug ?? "an unknown App"} concluded ${suite.conclusion ?? "?"}. Read the logs with read_failed_ci.`;
}

export function normalizeGitHub(name: string, delivery: string, payload: Record<string, unknown>, now: string): FormicaEvent | undefined {
  const repo = (payload.repository as { full_name?: string } | undefined)?.full_name;
  const action = payload.action as string | undefined;
  const sender = payload.sender as User | undefined;
  const base = { id: `github:${delivery}`, source: "github" as const, occurredAt: now };
  const issue = payload.issue as { number: number; labels?: { name: string }[]; user?: User; pull_request?: unknown } | undefined;
  const pr = payload.pull_request as { number: number; merged?: boolean; user?: User; head?: { sha: string; ref?: string } } | undefined;
  // 役割は、人間が通知の設定で絞るのと同じく、自分の PR と自分が頼まれたレビューの動きだけを知らせとして受ける。
  const author = (issue?.user ?? pr?.user)?.login;
  const authored = author === undefined ? {} : { author };
  switch (name) {
    case "issues": {
      if (issue === undefined || !["opened", "labeled", "unlabeled", "reopened", "edited", "closed"].includes(action ?? "")) return undefined;
      const labelName = (payload.label as { name?: string } | undefined)?.name;
      return {
        ...base,
        type: `github.issues.${action}`,
        // ラベルは付けた人の名で信頼を判断するので、付けた人を actor にし、ラベルにも残す。Issue の作者を actor にすると、
        // 信頼しない人が信頼する人の Issue にラベルを付けただけで、作者の信頼で本文が渡る。
        actor: actorOf(sender ?? issue.user),
        refs: { ...(repo === undefined ? {} : { repo }), issue: issue.number, ...authored },
        ...((action === "labeled" || action === "unlabeled") && labelName !== undefined ? { labels: [{ name: labelName, by: actorOf(sender) }] } : {}),
      };
    }
    case "issue_comment": {
      if (issue === undefined || action !== "created") return undefined;
      return {
        ...base,
        type: issue.pull_request === undefined ? "github.issue_comment.created" : "github.pr_comment.created",
        actor: actorOf(sender),
        refs: {
          ...(repo === undefined ? {} : { repo }),
          ...(issue.pull_request === undefined ? { issue: issue.number } : { pullRequest: issue.number }),
          ...authored,
        },
      };
    }
    case "pull_request": {
      if (pr === undefined || !["closed", "reopened", "opened", "synchronize", "review_requested"].includes(action ?? "")) return undefined;
      const title = (pr as { title?: string }).title ?? "";
      const body = (pr as { body?: string | null }).body ?? "";
      // revert の PR は、元の PR を指す反応として扱う。GitHub の Revert ボタンは本文に "Reverts owner/repo#N" と書く。
      // 本文の Reverts owner/repo#N は、このリポジトリの PR を指すときだけ revert として扱う。
      const match = /^Revert "/.test(title) ? /Reverts ([\w.-]+\/[\w.-]+)#(\d+)/.exec(body) : null;
      const reverted = match !== null && match[1] === repo ? match[2] : undefined;
      if (action === "closed" && pr.merged === true && reverted !== undefined) {
        return {
          ...base,
          type: "github.pull_request.reverted",
          actor: actorOf(sender),
          refs: { ...(repo === undefined ? {} : { repo }), pullRequest: Number(reverted), revertPullRequest: pr.number },
        };
      }
      const bump = dependabotPullRequest(payload);
      if (bump !== undefined && (action === "opened" || action === "reopened")) {
        // Dependabot が開いた version update の PR。judge が approve できるのは builder の PR だけなので、triage が Issue にし、
        // builder が上げを自分の PR に取り込んで、壊れたところを直す。
        return {
          ...base,
          type: "github.dependabot_pr.opened",
          actor: { kind: "system", name: "dependabot" },
          refs: { ...(repo === undefined ? {} : { repo }), pullRequest: pr.number, ...(pr.head?.sha === undefined ? {} : { commit: pr.head.sha }), incident: bump.incident },
        };
      }
      const kind = action === "closed" ? (pr.merged === true ? "merged" : "closed") : action;
      const reviewer = action === "review_requested" ? (payload.requested_reviewer as User | undefined)?.login : undefined;
      return {
        ...base,
        type: `github.pull_request.${kind}`,
        actor: actorOf(sender),
        refs: {
          ...(repo === undefined ? {} : { repo }),
          pullRequest: pr.number,
          ...(pr.head?.sha === undefined ? {} : { commit: pr.head.sha }),
          ...(pr.head?.ref === undefined ? {} : { branch: pr.head.ref }),
          ...authored,
          ...(reviewer === undefined ? {} : { reviewer }),
        },
      };
    }
    case "pull_request_review": {
      const review = payload.review as { state?: string } | undefined;
      if (pr === undefined || action !== "submitted") return undefined;
      return {
        ...base,
        type: `github.pull_request_review.${review?.state ?? "commented"}`,
        actor: actorOf(sender),
        refs: { ...(repo === undefined ? {} : { repo }), pullRequest: pr.number, ...authored },
      };
    }
    case "dependabot_alert":
    case "code_scanning_alert":
    case "secret_scanning_alert": {
      // GitHub が見つけた脆弱性、コードの問題、漏れた秘密。triage が障害と同じく Issue にする。開いたものと、また出たものだけを受ける。
      const alert = payload.alert as { number?: number } | undefined;
      if (alert?.number === undefined || !SECURITY_ACTIONS.includes(action ?? "")) return undefined;
      const sender = securityAlertSender(name, payload);
      if (sender === undefined) return undefined;
      const kind = name.replace(/_alert$/, "");
      return {
        ...base,
        type: `github.security_alert.${kind}`,
        // GitHub の App の書き込みと分けて名乗る。信頼ポリシーは、github-security のシステムにだけ修正と調査の候補を許す。
        actor: { kind: "system", name: sender },
        // 同じ alert のイベントは、triage が同じ障害として一つの Issue にまとめる。
        refs: { ...(repo === undefined ? {} : { repo }), alert: `${kind}#${alert.number}`, incident: `github-${kind}:${repo ?? "?"}#${alert.number}` },
      };
    }
    case "check_suite": {
      const suite = payload.check_suite as { conclusion?: string; head_sha?: string; head_branch?: string | null; pull_requests?: { number: number }[]; app?: { slug?: string } } | undefined;
      if (suite === undefined || action !== "completed") return undefined;
      const number = suite.pull_requests?.[0]?.number;
      const failed = defaultBranchFailure(payload);
      if (failed !== undefined) {
        // 既定のブランチの CI の失敗は、PR の CI と違って持ち主の builder がいない。triage が障害として Issue にする。fork の PR の
        // branch も main と名乗れ、コメントや schedule で走る workflow も main の commit で走るので、triage は Issue を立てる前に、
        // その commit が既定のブランチの上にあり、run が push か merge_group で同じリポジトリのコードから走ったかを GitHub で確かめる。
        // 鍵はここでは App で分け、triage が run の workflow で分け直す。
        return {
          ...base,
          type: "github.ci.failed",
          actor: { kind: "system", name: "github-ci" },
          refs: {
            ...(repo === undefined ? {} : { repo }),
            commit: failed.sha,
            branch: failed.branch,
            ...(suite.app?.slug === undefined ? {} : { ciApp: suite.app.slug }),
            ...(failed.checkSuite === undefined ? {} : { checkSuite: failed.checkSuite }),
            incident: ciIncidentKey(repo ?? "?", failed.branch, suite.app?.slug ?? "?"),
          },
        };
      }
      return {
        ...base,
        type: `github.check_suite.${suite.conclusion ?? "neutral"}`,
        actor: { kind: "system", name: "github" },
        refs: {
          ...(repo === undefined ? {} : { repo }),
          ...(number === undefined ? {} : { pullRequest: number }),
          ...(suite.head_sha === undefined ? {} : { commit: suite.head_sha }),
          ...(typeof suite.head_branch === "string" ? { branch: suite.head_branch } : {}),
          // どの App の check suite かを残す。CI として数えるのは固定層が決めた App だけ。
          ...(suite.app?.slug === undefined ? {} : { ciApp: suite.app.slug }),
        },
      };
    }
    default:
      return undefined;
  }
}
