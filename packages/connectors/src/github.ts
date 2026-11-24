import type { Actor, FormicaEvent } from "@formica/core";

/**
 * GitHub の REST API のうち formica が使う範囲。base URL を変えれば mock-github にも本物にもつながり、
 * connector と publisher のコードは変わらない。トークンは publisher の Pod にだけつながる Secret から読む。
 */
export class GitHubClient {
  readonly #baseUrl: string;
  readonly #token: () => Promise<string>;

  constructor(options: { readonly baseUrl: string; readonly token: () => Promise<string> }) {
    this.#baseUrl = options.baseUrl.replace(/\/$/, "");
    this.#token = options.token;
  }

  async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${this.#baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await this.#token()}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new GitHubError(response.status, `${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
    return (text === "" ? undefined : JSON.parse(text)) as T;
  }

  createPullRequest(repo: string, pr: { title: string; head: string; base: string; body: string }) {
    return this.#request<{ number: number; html_url: string; head: { sha: string } }>("POST", `/repos/${repo}/pulls`, pr);
  }

  getPullRequest(repo: string, number: number) {
    return this.#request<{ number: number; state: string; merged: boolean; head: { sha: string; ref: string } }>(
      "GET",
      `/repos/${repo}/pulls/${number}`,
    );
  }

  listPullRequests(repo: string, head: string) {
    return this.#request<{ number: number; html_url: string; head: { sha: string } }[]>(
      "GET",
      `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(head)}`,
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

  /** commit の check suite。GitHub Actions は workflow ごとに一つ作るので、CI の結果は全部を見て決める。 */
  checkSuites(repo: string, sha: string) {
    return this.#request<{ check_suites: { app: { slug: string } | null; status: string; conclusion: string | null }[] }>(
      "GET",
      `/repos/${repo}/commits/${sha}/check-suites?per_page=100`,
    );
  }

  createIssueComment(repo: string, issue: number, body: string) {
    return this.#request<{ id: number }>("POST", `/repos/${repo}/issues/${issue}/comments`, { body });
  }

  /** Issue と PR のコメント。やり直したときに、もう書いたコメントを本文の印で探すのに使う。 */
  async issueComments(repo: string, issue: number): Promise<{ id: number; body: string; login: string }[]> {
    const out: { id: number; body: string; login: string }[] = [];
    for (let page = 1; page <= 30; page++) {
      const comments = await this.#request<{ id: number; body?: string; user?: { login?: string } | null }[]>("GET", `/repos/${repo}/issues/${issue}/comments?per_page=100&page=${page}`);
      out.push(...comments.map((c) => ({ id: c.id, body: c.body ?? "", login: c.user?.login ?? "" })));
      if (comments.length < 100) return out;
    }
    throw new Error(`${repo}#${issue} has too many comments to check`);
  }

  /** 新しい順の Issue の一頁。やり直したときに、いま立てたばかりの Issue を本文の印で探すのに使う。 */
  recentIssues(repo: string) {
    return this.#request<{ number: number; body?: string | null; user?: { login?: string } | null }[]>("GET", `/repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=100`);
  }

  createIssue(repo: string, issue: { title: string; body: string }) {
    return this.#request<{ number: number; html_url: string }>("POST", `/repos/${repo}/issues`, issue);
  }

  getRef(repo: string, branch: string) {
    return this.#request<{ object: { sha: string } }>("GET", `/repos/${repo}/git/ref/heads/${branch}`);
  }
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
export function normalizeGitHub(name: string, delivery: string, payload: Record<string, unknown>, now: string): FormicaEvent | undefined {
  const repo = (payload.repository as { full_name?: string } | undefined)?.full_name;
  const action = payload.action as string | undefined;
  const sender = payload.sender as User | undefined;
  const base = { id: `github:${delivery}`, source: "github" as const, occurredAt: now };
  const issue = payload.issue as { number: number; labels?: { name: string }[]; user?: User; pull_request?: unknown } | undefined;
  const pr = payload.pull_request as { number: number; merged?: boolean; user?: User; head?: { sha: string } } | undefined;
  switch (name) {
    case "issues": {
      if (issue === undefined || !["opened", "labeled", "reopened", "edited", "closed"].includes(action ?? "")) return undefined;
      const labelName = (payload.label as { name?: string } | undefined)?.name;
      return {
        ...base,
        type: `github.issues.${action}`,
        // ラベルは付けた人の名で信頼を判断するので、付けた人を actor にし、ラベルにも残す。Issue の作者を actor にすると、
        // 信頼しない人が信頼する人の Issue にラベルを付けただけで、作者の信頼で本文が渡る。
        actor: actorOf(sender ?? issue.user),
        refs: { ...(repo === undefined ? {} : { repo }), issue: issue.number },
        ...(action === "labeled" && labelName !== undefined ? { labels: [{ name: labelName, by: actorOf(sender) }] } : {}),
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
        },
      };
    }
    case "pull_request": {
      if (pr === undefined || !["closed", "reopened", "opened", "synchronize"].includes(action ?? "")) return undefined;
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
          refs: { ...(repo === undefined ? {} : { repo }), pullRequest: Number(reverted) },
        };
      }
      const kind = action === "closed" ? (pr.merged === true ? "merged" : "closed") : action;
      return {
        ...base,
        type: `github.pull_request.${kind}`,
        actor: actorOf(sender),
        refs: { ...(repo === undefined ? {} : { repo }), pullRequest: pr.number, ...(pr.head?.sha === undefined ? {} : { commit: pr.head.sha }) },
      };
    }
    case "pull_request_review": {
      const review = payload.review as { state?: string } | undefined;
      if (pr === undefined || action !== "submitted") return undefined;
      return {
        ...base,
        type: `github.pull_request_review.${review?.state ?? "commented"}`,
        actor: actorOf(sender),
        refs: { ...(repo === undefined ? {} : { repo }), pullRequest: pr.number },
      };
    }
    case "check_suite": {
      const suite = payload.check_suite as { conclusion?: string; head_sha?: string; pull_requests?: { number: number }[]; app?: { slug?: string } } | undefined;
      if (suite === undefined || action !== "completed") return undefined;
      const number = suite.pull_requests?.[0]?.number;
      return {
        ...base,
        type: `github.check_suite.${suite.conclusion ?? "neutral"}`,
        actor: { kind: "system", name: "github" },
        refs: {
          ...(repo === undefined ? {} : { repo }),
          ...(number === undefined ? {} : { pullRequest: number }),
          ...(suite.head_sha === undefined ? {} : { commit: suite.head_sha }),
          // どの App の check suite かを残す。CI として数えるのは固定層が決めた App だけ。
          ...(suite.app?.slug === undefined ? {} : { ciApp: suite.app.slug }),
        },
      };
    }
    default:
      return undefined;
  }
}
