import { QUARANTINE_LABEL, type AuditSink, type Role, type SessionInfo } from "@formica/core";

/** respond が読む監査の記録の行。PostgresAuditLog の AuditRow の一部。 */
interface AuditedWrite {
  readonly sessionId: string | null;
  readonly kind: string;
  readonly subject: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

/** respond が使う GitHub の操作。人の token で呼ぶ。役割の App では隔離の印を付けられない。 */
export interface RespondGitHub {
  getPullRequest(repo: string, number: number): Promise<{ number: number; state: string; merged: boolean; merge_commit_sha?: string | null; html_url?: string; head: { ref: string; sha: string } }>;
  listPullRequests(repo: string, head: string): Promise<readonly { number: number }[]>;
  addLabel(repo: string, number: number, label: string): Promise<void>;
  closePullRequest(repo: string, number: number): Promise<void>;
}

export interface RespondDeps {
  readonly sessions: { get(sessionId: string): Promise<SessionInfo | undefined>; ownedBySession(sessionId: string): Promise<readonly SessionInfo[]>; close(sessionId: string): Promise<void> };
  readonly grants: { revoke(kind: "session" | "role", subject: string, reason: string): Promise<void>; ofSession(sessionId: string): Promise<readonly { readonly repo: string; readonly refPrefix: string }[]> };
  readonly audit: AuditSink & { ofSession(sessionId: string, kinds?: readonly string[]): Promise<readonly AuditedWrite[]> };
  /** Temporal の session の workflow を止める。Temporal を使わない手元の起動では渡さない。 */
  readonly abort?: (sessionId: string, role: Role, reason: string) => Promise<void>;
  /** session の重い sandbox の claim を消す。消した namespace を返す。 */
  readonly deleteSandbox?: (sessionId: string) => Promise<readonly string[]>;
  readonly github?: RespondGitHub;
  readonly reason?: string;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface RespondReport {
  readonly sessions: readonly string[];
  readonly sandboxes: readonly { readonly sessionId: string; readonly namespaces: readonly string[] }[];
  /** 開いていた PR。隔離の印を付けて閉じた。 */
  readonly quarantined: readonly { readonly repo: string; readonly number: number; readonly url?: string }[];
  /** merge された PR。人が revert するときに使う。 */
  readonly merged: readonly { readonly repo: string; readonly number: number; readonly mergeCommit?: string; readonly url?: string }[];
  /** session が push した commit。 */
  readonly pushed: readonly { readonly repo: string; readonly ref: string; readonly sha: string }[];
  readonly problems: readonly string[];
}

/**
 * 人が一つの session を始末する。session と、その session が持つ作業の session の push の許しを取り消し、認証の proxy にその
 * session の要求を断らせ、session を止めて重い sandbox を消す。開いている PR には隔離の印を付けて閉じ、merge された PR と push
 * した commit を並べて返す。revert は人が判断して行う。tenets.md のとおり、人は製品を手で直さず、レビューを付けて閉じる。
 *
 * 取り消しを最初に行う。後の段が落ちても、その session はもう書けない。
 */
export async function respond(sessionId: string, deps: RespondDeps): Promise<RespondReport> {
  const reason = deps.reason ?? "a person ran formica respond";
  const problems: string[] = [];
  const root = await deps.sessions.get(sessionId);
  if (root === undefined) throw new Error(`no session ${sessionId}`);
  const children = await deps.sessions.ownedBySession(sessionId);
  const all = [root, ...children];

  for (const session of all) await deps.grants.revoke("session", session.sessionId, reason);
  await deps.audit.append({ sessionId, role: "operator", kind: "revoke", subject: sessionId, detail: { sessions: all.map((s) => s.sessionId), reason } });

  for (const session of all) {
    try {
      await deps.abort?.(session.sessionId, session.role, reason);
    } catch (error) {
      problems.push(`could not stop the workflow of ${session.sessionId}: ${String(error).slice(0, 200)}`);
    }
    await deps.sessions.close(session.sessionId);
  }

  const sandboxes: { sessionId: string; namespaces: readonly string[] }[] = [];
  if (deps.deleteSandbox !== undefined) {
    for (const session of all) {
      try {
        const namespaces = await deps.deleteSandbox(session.sessionId);
        if (namespaces.length > 0) sandboxes.push({ sessionId: session.sessionId, namespaces });
      } catch (error) {
        problems.push(`could not delete the sandbox of ${session.sessionId}: ${String(error).slice(0, 200)}`);
      }
    }
  }

  // session が開いた PR と push した branch を、監査の記録と push の許しから拾う。
  const pulls = new Map<string, { repo: string; number: number }>();
  const pushed: { repo: string; ref: string; sha: string }[] = [];
  const branches = new Set<string>();
  for (const session of all) {
    for (const row of await deps.audit.ofSession(session.sessionId, ["proxy_write"])) {
      const detail = row.detail;
      const repo = typeof detail.repo === "string" ? detail.repo : row.subject;
      if (typeof detail.pullRequest === "number") pulls.set(`${repo}#${detail.pullRequest}`, { repo, number: detail.pullRequest });
      if (Array.isArray(detail.refs)) {
        for (const ref of detail.refs as { ref?: unknown; new?: unknown }[]) {
          if (typeof ref.ref !== "string" || typeof ref.new !== "string" || /^0+$/.test(ref.new)) continue;
          pushed.push({ repo, ref: ref.ref, sha: ref.new });
          branches.add(`${repo} ${ref.ref}`);
        }
      }
    }
    for (const grant of await deps.grants.ofSession(session.sessionId)) branches.add(`${grant.repo} ${grant.refPrefix}`);
  }

  const quarantined: { repo: string; number: number; url?: string }[] = [];
  const merged: { repo: string; number: number; mergeCommit?: string; url?: string }[] = [];
  const github = deps.github;
  if (github === undefined) {
    if (pulls.size > 0 || branches.size > 0) problems.push("no GitHub token was given, so the pull requests were not quarantined");
  } else {
    for (const entry of branches) {
      const [repo, ref] = entry.split(" ") as [string, string];
      if (!ref.startsWith("refs/heads/formica/issue-")) continue;
      const head = `${repo.split("/")[0]!}:${ref.replace(/^refs\/heads\//, "")}`;
      try {
        for (const pr of await github.listPullRequests(repo, head)) pulls.set(`${repo}#${pr.number}`, { repo, number: pr.number });
      } catch (error) {
        problems.push(`could not list the pull requests of ${head}: ${String(error).slice(0, 200)}`);
      }
    }
    for (const { repo, number } of pulls.values()) {
      try {
        const pr = await github.getPullRequest(repo, number);
        const url = pr.html_url === undefined ? {} : { url: pr.html_url };
        if (pr.merged) {
          merged.push({ repo, number, ...(pr.merge_commit_sha === undefined || pr.merge_commit_sha === null ? {} : { mergeCommit: pr.merge_commit_sha }), ...url });
        } else if (pr.state === "open") {
          // 印を先に付ける。閉じ損ねても、印があれば認証の proxy が auto-merge を断り、どの役割も印を外せない。
          await github.addLabel(repo, number, QUARANTINE_LABEL);
          await github.closePullRequest(repo, number);
          quarantined.push({ repo, number, ...url });
        }
      } catch (error) {
        problems.push(`could not quarantine ${repo}#${number}: ${String(error).slice(0, 200)}`);
      }
    }
  }
  const report: RespondReport = { sessions: all.map((s) => s.sessionId), sandboxes, quarantined, merged, pushed, problems };
  await deps.audit.append({ sessionId, role: "operator", kind: "respond", subject: sessionId, detail: { quarantined, merged, pushed: pushed.length, problems } });
  return report;
}

/** 人の token で GitHub を呼ぶ respond 用の client。 */
export function respondGitHub(apiUrl: string, token: () => Promise<string>, call: typeof fetch = fetch): RespondGitHub {
  const api = apiUrl.replace(/\/$/, "");
  const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const answer = await call(`${api}${path}`, {
      method,
      headers: { authorization: `Bearer ${await token()}`, accept: "application/vnd.github+json", "content-type": "application/json", "x-github-api-version": "2022-11-28" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await answer.text();
    if (!answer.ok) throw new Error(`${method} ${path}: ${answer.status} ${text.slice(0, 200)}`);
    return (text === "" ? undefined : JSON.parse(text)) as T;
  };
  return {
    getPullRequest: (repo, number) => request("GET", `/repos/${repo}/pulls/${number}`),
    listPullRequests: (repo, head) => request("GET", `/repos/${repo}/pulls?state=all&head=${encodeURIComponent(head)}`),
    addLabel: async (repo, number, label) => void (await request("POST", `/repos/${repo}/issues/${number}/labels`, { labels: [label] })),
    closePullRequest: async (repo, number) => void (await request("PATCH", `/repos/${repo}/pulls/${number}`, { state: "closed" })),
  };
}
