import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SIGNAL_OWNERS } from "../src/extensions/github.ts";
import { triedMark } from "../src/fixed-try.ts";
import { forbiddenMarks, githubWriteRefusal, LABEL_OWNERS, MARK_OWNERS, pushedRefs, pushRefusal } from "../src/github-policy.ts";

const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
const push = (...refs: string[]) => Buffer.from(`${refs.map((ref) => pkt(`${"0".repeat(40)} ${"b".repeat(40)} ${ref}\0report-status`)).join("")}0000PACK`);

describe("what each role may write to GitHub when every role shares one App", () => {
  it("lets only the owner of a signal label give it, and the PM take back the planner's low confidence", () => {
    const labels = "/repos/acme/web/issues/3/labels";
    expect(githubWriteRefusal("pm", "POST", labels, JSON.stringify({ labels: ["formica:ready"] }))).toBeUndefined();
    expect(githubWriteRefusal("builder", "POST", labels, JSON.stringify({ labels: ["formica:ready"] }))).toMatch(/only pm/);
    expect(githubWriteRefusal("builder", "POST", labels, JSON.stringify(["formica:triaged"]))).toMatch(/only triage/);
    expect(githubWriteRefusal("builder", "DELETE", `${labels}/formica%3Aready`, "")).toMatch(/only pm/);
    expect(githubWriteRefusal("pm", "DELETE", `${labels}/formica:low-confidence`, "")).toBeUndefined();
    expect(githubWriteRefusal("pm", "POST", labels, JSON.stringify({ labels: ["formica:low-confidence"] }))).toMatch(/only planner/);
    // 名前の決まっていない formica: のラベルも、ほかのラベルを全部消す置き換えも通さない。製品のラベルは誰でも付けられる。
    expect(githubWriteRefusal("qa", "POST", labels, JSON.stringify({ labels: ["formica:approved"] }))).toMatch(/not a label/);
    expect(githubWriteRefusal("pm", "PUT", labels, JSON.stringify({ labels: ["formica:ready"] }))).toMatch(/remove other roles/);
    expect(githubWriteRefusal("pm", "DELETE", labels, "")).toMatch(/remove other roles/);
    expect(githubWriteRefusal("builder", "POST", labels, JSON.stringify({ labels: ["bug"] }))).toBeUndefined();
    expect(githubWriteRefusal("builder", "PATCH", "/repos/acme/web/issues/3", JSON.stringify({ labels: [] }))).toMatch(/remove other roles/);
    expect(githubWriteRefusal("builder", "POST", "/repos/acme/web/issues", JSON.stringify({ title: "x", labels: ["formica:triaged"] }))).toMatch(/only triage/);
  });

  it("lets only the builder hold an issue with formica:held, and the PM take the builder off it", () => {
    const labels = "/repos/acme/web/issues/3/labels";
    expect(githubWriteRefusal("builder", "POST", labels, JSON.stringify({ labels: ["formica:held"] }))).toBeUndefined();
    expect(githubWriteRefusal("builder", "DELETE", `${labels}/formica%3Aheld`, "")).toBeUndefined();
    expect(githubWriteRefusal("pm", "DELETE", `${labels}/formica%3Aheld`, "")).toBeUndefined();
    expect(githubWriteRefusal("pm", "POST", labels, JSON.stringify({ labels: ["formica:held"] }))).toMatch(/only builder/);
    expect(githubWriteRefusal("judge", "DELETE", `${labels}/formica%3Aheld`, "")).toMatch(/only builder/);
  });

  it("knows every signal label the roles give, with the same owner", () => {
    for (const [label, owner] of Object.entries(SIGNAL_OWNERS)) expect(LABEL_OWNERS[label], label).toEqual([owner]);
  });

  it("knows every mark the roles write, so the proxy does not refuse a role's own comment", () => {
    const src = new URL("../src/", import.meta.url).pathname;
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    const used = new Set(files.flatMap((f) => [...readFileSync(join(src, f), "utf8").matchAll(/<!-- formica:([a-z-]+)/g)].map((m) => m[1]!)));
    expect(used.size).toBeGreaterThan(10);
    for (const mark of used) expect(mark === "once" || mark in MARK_OWNERS, mark).toBe(true);
    // 同じコメントを二度書かないための once の印は、どの役割も書く。
    for (const role of ["triage", "pm", "planner", "qa", "builder", "judge"] as const) expect(forbiddenMarks(role, "done\n\n<!-- formica:once:x -->")).toEqual([]);
    expect(forbiddenMarks("triage", "<!-- formica:bug abc -->")).toEqual([]);
    // judge が人の固定層の PR に残す、rig を流した head の印。ほかの役割には書かせない。
    expect(forbiddenMarks("judge", triedMark("a".repeat(40)))).toEqual([]);
    expect(forbiddenMarks("builder", triedMark("a".repeat(40)))).toEqual(["fixed-layer-tried"]);
    expect(forbiddenMarks("builder", "<!-- formica:bug abc -->")).toEqual(["bug"]);
  });

  it("lets only the owner of a mark write a comment, issue, review or pull request carrying it", () => {
    const comment = "/repos/acme/web/issues/3/comments";
    expect(githubWriteRefusal("pm", "POST", comment, JSON.stringify({ body: "<!-- formica:spec -->\n## Spec" }))).toBeUndefined();
    expect(githubWriteRefusal("builder", "POST", comment, JSON.stringify({ body: "<!-- formica:spec -->\n## Spec" }))).toMatch(/mark spec/);
    expect(githubWriteRefusal("builder", "POST", comment, JSON.stringify({ body: "done <!--formica:plan" }))).toMatch(/mark plan/);
    expect(githubWriteRefusal("builder", "POST", comment, JSON.stringify({ body: "<!-- formica:pushed -->\nPushed" }))).toBeUndefined();
    expect(githubWriteRefusal("builder", "POST", "/repos/acme/web/pulls", JSON.stringify({ title: "x", body: "<!-- formica:needs-human -->" }))).toMatch(/needs-human/);
    expect(forbiddenMarks("qa", "<!-- formica:made-up -->")).toEqual(["made-up"]);
  });

  it("keeps reviews and statuses for judge, pull requests and auto-merge for builder, and branch changes for git push", () => {
    expect(githubWriteRefusal("judge", "POST", "/repos/acme/web/pulls/9/reviews", JSON.stringify({ event: "APPROVE" }))).toBeUndefined();
    expect(githubWriteRefusal("builder", "POST", "/repos/acme/web/pulls/9/reviews", JSON.stringify({ event: "APPROVE" }))).toMatch(/only judge/);
    expect(githubWriteRefusal("builder", "POST", `/repos/acme/web/statuses/${"a".repeat(40)}`, JSON.stringify({ state: "success", context: "formica/judge" }))).toMatch(/only judge/);
    expect(githubWriteRefusal("builder", "POST", "/repos/acme/web/pulls", JSON.stringify({ title: "x", head: "formica/issue-3" }))).toBeUndefined();
    expect(githubWriteRefusal("pm", "POST", "/repos/acme/web/pulls", JSON.stringify({ title: "x" }))).toMatch(/only builder/);
    expect(githubWriteRefusal("judge", "PUT", "/repos/acme/web/pulls/9/merge", "{}")).toMatch(/ruleset/);
    // PR の本文を書き換えるのは builder だけ。証拠のコメントの印も builder だけが書く。
    expect(githubWriteRefusal("builder", "PATCH", "/repos/acme/web/pulls/9", JSON.stringify({ body: "Closes #3" }))).toBeUndefined();
    expect(githubWriteRefusal("judge", "PATCH", "/repos/acme/web/pulls/9", JSON.stringify({ body: "x" }))).toMatch(/only builder edits/);
    expect(githubWriteRefusal("builder", "POST", "/repos/acme/web/issues/9/comments", JSON.stringify({ body: "<!-- formica:evidence -->" }))).toBeUndefined();
    expect(githubWriteRefusal("judge", "POST", "/repos/acme/web/issues/9/comments", JSON.stringify({ body: "<!-- formica:evidence -->" }))).toMatch(/evidence/);
    expect(githubWriteRefusal("builder", "PATCH", "/repos/acme/web/git/refs/heads/main", "{}")).toMatch(/git push/);
    const auto = JSON.stringify({ query: "mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH }) { pullRequest { number } } }" });
    expect(githubWriteRefusal("builder", "POST", "/graphql", auto)).toBeUndefined();
    expect(githubWriteRefusal("pm", "POST", "/graphql", auto)).toMatch(/mutation/);
    expect(githubWriteRefusal("judge", "POST", "/graphql", JSON.stringify({ query: "query { viewer { login } }" }))).toBeUndefined();
    expect(githubWriteRefusal("builder", "POST", "/graphql", JSON.stringify({ query: "mutation { mergePullRequest(input: { pullRequestId: \"x\" }) { clientMutationId } }" }))).toMatch(/mutation/);
    expect(githubWriteRefusal("builder", "GET", "/repos/acme/web/issues", "")).toBeUndefined();
  });

  it("lets only builder push, and only to formica/ branches", () => {
    expect(pushedRefs(push("refs/heads/formica/issue-3", "refs/heads/formica/issue-4"))).toEqual(["refs/heads/formica/issue-3", "refs/heads/formica/issue-4"]);
    expect(pushRefusal("builder", push("refs/heads/formica/issue-3"))).toBeUndefined();
    expect(pushRefusal("builder", push("refs/heads/formica/evidence-issue-3"))).toBeUndefined();
    expect(pushRefusal("builder", push("refs/heads/formica/issue-3", "refs/heads/main"))).toMatch(/refs\/heads\/main/);
    expect(pushRefusal("builder", push("refs/tags/v1"))).toMatch(/refs\/tags\/v1/);
    expect(pushRefusal("pm", push("refs/heads/formica/issue-3"))).toMatch(/does not push/);
    // 大きな push の前に git が送る、flush だけの確かめの要求は通す。ref を一つも書き換えない。
    expect(pushRefusal("builder", Buffer.from("0000"))).toBeUndefined();
    expect(pushRefusal("pm", Buffer.from("0000"))).toMatch(/does not push/);
    expect(pushRefusal("builder", Buffer.alloc(0))).toMatch(/no branch/);
  });
});
