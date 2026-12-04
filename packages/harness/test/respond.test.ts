import { describe, expect, it } from "vitest";
import type { AuditRecord, SessionInfo } from "@formica/core";
import { respond, type RespondGitHub } from "../src/respond.ts";

const sessions: Record<string, SessionInfo> = {
  builder: { sessionId: "builder", role: "builder", status: "open" },
  "builder-acme-web-7-3": { sessionId: "builder-acme-web-7-3", role: "builder", status: "open", owner: { sessionId: "builder", taskId: 3 } },
};

describe("formica respond", () => {
  it("revokes first, stops the session and its desks, quarantines the open pull requests and lists what was merged", async () => {
    const steps: string[] = [];
    const audit: AuditRecord[] = [];
    const labels: string[] = [];
    const closed: number[] = [];
    const github: RespondGitHub = {
      getPullRequest: (repo, number) =>
        Promise.resolve(number === 11 ? { number, state: "open", merged: false, head: { ref: "formica/issue-7", sha: "b" }, html_url: `https://github.com/${repo}/pull/11` } : { number, state: "closed", merged: true, merge_commit_sha: "c0ffee", head: { ref: "formica/issue-5", sha: "a" } }),
      listPullRequests: (_repo, head) => Promise.resolve(head === "acme:formica/issue-7" ? [{ number: 11 }] : []),
      addLabel: (_repo, number, label) => Promise.resolve(void labels.push(`${number}:${label}`)),
      closePullRequest: (_repo, number) => Promise.resolve(void closed.push(number)),
    };
    const report = await respond("builder", {
      sessions: {
        get: (id) => Promise.resolve(sessions[id]),
        ownedBySession: (id) => Promise.resolve(Object.values(sessions).filter((s) => s.owner?.sessionId === id)),
        close: (id) => Promise.resolve(void steps.push(`close ${id}`)),
      },
      grants: {
        revoke: (kind, subject) => Promise.resolve(void steps.push(`revoke ${kind} ${subject}`)),
        ofSession: (id) => Promise.resolve(id === "builder" ? [{ repo: "acme/web", refPrefix: "refs/heads/formica/issue-7" }] : []),
      },
      audit: {
        append: (entry) => Promise.resolve(void audit.push(entry)),
        ofSession: (id) =>
          Promise.resolve(
            id === "builder"
              ? [
                  { sessionId: "builder", kind: "proxy_write", subject: "acme/web", detail: { repo: "acme/web", pullRequest: 9 } },
                  { sessionId: "builder", kind: "proxy_write", subject: "acme/web", detail: { repo: "acme/web", refs: [{ old: "0".repeat(40), new: "d".repeat(40), ref: "refs/heads/formica/issue-7" }] } },
                ]
              : [],
          ),
      },
      abort: (id) => Promise.resolve(void steps.push(`abort ${id}`)),
      deleteSandbox: (id) => Promise.resolve(id === "builder-acme-web-7-3" ? ["formica-sandbox"] : []),
      github,
    });
    // 取り消しがどの段よりも先に来る。後の段が落ちても、その session はもう書けない。
    expect(steps.slice(0, 2)).toEqual(["revoke session builder", "revoke session builder-acme-web-7-3"]);
    expect(steps).toContain("abort builder-acme-web-7-3");
    expect(steps).toContain("close builder");
    expect(report.sandboxes).toEqual([{ sessionId: "builder-acme-web-7-3", namespaces: ["formica-sandbox"] }]);
    expect(labels).toEqual(["11:formica:quarantined"]);
    expect(closed).toEqual([11]);
    expect(report.quarantined).toEqual([{ repo: "acme/web", number: 11, url: "https://github.com/acme/web/pull/11" }]);
    expect(report.merged).toEqual([{ repo: "acme/web", number: 9, mergeCommit: "c0ffee" }]);
    expect(report.pushed).toEqual([{ repo: "acme/web", ref: "refs/heads/formica/issue-7", sha: "d".repeat(40) }]);
    expect(audit.map((a) => a.kind)).toEqual(["revoke", "respond"]);
  });

  it("still revokes and reports when there is no GitHub token", async () => {
    const report = await respond("builder", {
      sessions: { get: (id) => Promise.resolve(sessions[id]), ownedBySession: () => Promise.resolve([]), close: () => Promise.resolve() },
      grants: { revoke: () => Promise.resolve(), ofSession: () => Promise.resolve([{ repo: "acme/web", refPrefix: "refs/heads/formica/issue-7" }]) },
      audit: { append: () => Promise.resolve(), ofSession: () => Promise.resolve([]) },
    });
    expect(report.problems).toEqual(["no GitHub token was given, so the pull requests were not quarantined"]);
  });

  it("refuses a session that does not exist", async () => {
    await expect(
      respond("nobody", {
        sessions: { get: () => Promise.resolve(undefined), ownedBySession: () => Promise.resolve([]), close: () => Promise.resolve() },
        grants: { revoke: () => Promise.resolve(), ofSession: () => Promise.resolve([]) },
        audit: { append: () => Promise.resolve(), ofSession: () => Promise.resolve([]) },
      }),
    ).rejects.toThrow(/no session nobody/);
  });
});
