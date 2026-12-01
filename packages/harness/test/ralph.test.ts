import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ToolResultEntry, type Extension } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { MemoryObjectStore, textOf } from "@formica/core";
import { LocalDaemonProvider, SandboxRouter, snapshotWorktree, type SandboxProvider } from "@formica/sandbox";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sh } from "../src/checks.ts";
import { RequestDoc, ResultDoc, SandboxDoc, WorktreeDoc } from "../src/docs.ts";
import { CodingExtension } from "../src/extensions/coding.ts";
import { createRalphExtension, failureSignature, INTERRUPTED_NOTE, RalphDoc, SAME_FAILURE_LIMIT, type RalphOptions } from "../src/extensions/ralph.ts";
import { exampleRules } from "../../core/test/rules.ts";
import { createReviewExtension, treeFingerprint } from "../src/extensions/review.ts";
import { createBrowserExtension } from "../src/extensions/browser.ts";
import { createSubagentExtension } from "../src/extensions/subagent.ts";
import { browserDir } from "@formica/sandbox";
import { browse, browserTarget } from "../src/browser-run.ts";
import { runDir } from "../src/rig-run.ts";
import { execFileSync } from "node:child_process";
import { createEnvFactory } from "../src/sandbox-env.ts";
import { fauxAssistantMessage, fauxToolCall, harnessWith } from "./helpers.ts";

const routers: SandboxRouter[] = [];
afterEach(async () => {
  for (const r of routers.splice(0)) await r.close(context);
});

const rig = {
  name: "tiny",
  pool: "node",
  setup: [],
  checks: [{ name: "test", command: "grep -qx right app.txt" }],
  probes: [],
};

/** 土台のリポジトリを作って bundle にし、builder の session に依頼が届いた状態を作る。 */
async function builder(maxContinues: number, manifest: object = rig, provider: SandboxProvider = new LocalDaemonProvider(), more: readonly Extension[] = [], ralph: Partial<RalphOptions> = {}, request: Record<string, unknown> = {}) {
  const objects = new MemoryObjectStore();
  const sessionId = `builder-${Math.random().toString(36).slice(2)}`;
  const router = new SandboxRouter({ provider, pool: "node", idleMs: 60_000 });
  routers.push(router);
  const seed = await router.heavy(`seed-${sessionId}`);
  await sh(seed.env, "git init -q . && echo start > app.txt && git add . && git -c user.name=x -c user.email=x@x commit -qm base", context);
  const base = await snapshotWorktree(seed.env, objects, { workdir: seed.env.cwd, prefix: "base" }, context);
  const h = await harnessWith({
    extensions: [CodingExtension, createReviewExtension(), createBrowserExtension(), createRalphExtension({ objects, sessionId, maxContinues, ...ralph }), ...more],
    extra: { env: createEnvFactory({ router, objects, sessionId, defaultMode: "heavy" }) },
  });
  await h.root.commit(async (tx) => {
    (await tx.doc(SandboxDoc, h.root.id)).mode = "heavy";
    (await tx.doc(RequestDoc, h.root.id)).data = { rig: manifest as never, base: { sha: base.sha, bundleKey: base.bundleKey }, item: { title: "make it right" }, ...(request as object) };
  }, context);
  return { h, router, sessionId, base, objects };
}

const write = (content: string) =>
  fauxAssistantMessage(fauxToolCall("write", { path: "app.txt", content: `${content}\n` }), { stopReason: "toolUse" });
const review = fauxAssistantMessage(fauxToolCall("review", {}), { stopReason: "toolUse" });

describe("ralph extension", () => {
  it("sends the builder back until the checks pass and the review is done, then commits and tags", async () => {
    const { h, router, sessionId } = await builder(5);
    try {
      h.faux.setResponses([write("wrong"), fauxAssistantMessage("done"), write("right"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const result = (await h.harness.snapshot(ResultDoc, h.root.id, context))?.value;
      expect(result).toMatchObject({ status: "done", tag: "ralph-1" });
      const worktree = await h.harness.snapshot(WorktreeDoc, h.root.id, context);
      expect(worktree?.sha).toBe(result?.sha);
      const { env } = await router.heavy(sessionId);
      expect((await sh(env, "git log --format=%s -1 && git tag", context)).output).toBe("ralph: make it right\nralph-1\n");
      expect(h.faux.getPendingResponseCount()).toBe(0);
    } finally {
      await h.close();
    }
  });

  it("leaves the provenance in the commit's trailers and in the evidence, with the hash of each lockfile", async () => {
    const provenance = () => ({ role: "builder", session: "builder-x", model: "amazon-bedrock/m", fixedLayer: { version: "test", sha256: "b".repeat(64) }, image: "acme/node:1" });
    const { h, router, sessionId, objects } = await builder(5, rig, undefined, [], { provenance, rules: () => exampleRules }, { repo: "acme/shop", issue: 4 });
    try {
      h.faux.setResponses([write("right"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const result = (await h.harness.snapshot(ResultDoc, h.root.id, context))?.value;
      expect(result).toMatchObject({ status: "done", tag: "ralph-1" });
      const { env } = await router.heavy(sessionId);
      const trailers = await sh(env, "git log -1 --format='%(trailers)'", context);
      expect(trailers.output).toContain("Formica-Role: builder\nFormica-Session: builder-x\nFormica-Issue: acme/shop#4\nFormica-Model: amazon-bedrock/m\n");
      expect(trailers.output).toContain(`Formica-Fixed-Layer: test sha256:${"b".repeat(64)}`);
      expect(trailers.output).toContain("Formica-Image: acme/node:1");
      const manifest = JSON.parse(textOf(await objects.get(result?.evidenceKey as string))!) as { provenance: unknown; lockfiles: unknown };
      expect(manifest.provenance).toEqual({ ...provenance(), issue: "acme/shop#4" });
      expect(manifest.lockfiles).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("sends the builder back while a lockfile pins a package the fixed layer denies, and never commits it", async () => {
    const rules = () => ({ ...exampleRules, denylist: { packages: ["event-stream@3.3.6"] } });
    const lock = JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/event-stream": { version: "3.3.6" } } });
    const { h, router, sessionId, base } = await builder(1, rig, undefined, [], { rules });
    try {
      // write の道具は lockfile を書かないので、依存を入れる道具が書いたように bash で置く。
      const writeLock = fauxAssistantMessage(fauxToolCall("bash", { command: `printf '%s' '${lock}' > package-lock.json` }), { stopReason: "toolUse" });
      h.faux.setResponses([writeLock, write("right"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done"), fauxAssistantMessage("still done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const result = (await h.harness.snapshot(ResultDoc, h.root.id, context))?.value;
      expect(result).toMatchObject({ status: "failed" });
      expect(result?.reason as string).toContain("package-lock.json pins event-stream@3.3.6");
      const { env } = await router.heavy(sessionId);
      expect((await sh(env, "git rev-parse HEAD", context)).output.trim()).toBe(base.sha);
    } finally {
      await h.close();
    }
  });

  it("does not ask for a check or a charter whose when does not hold yet, and leaves it out of the result as skipped", async () => {
    // 画面の確かめと charter は、web/ ができるまで当てはまらない。まだ無い機能の確かめを求めると、その前の作業が終われない。
    const later = {
      ...rig,
      checks: [...rig.checks, { name: "storybook", command: "false", when: "test -d web" }, { name: "lint", command: "grep -q right app.txt", when: "test -f app.txt" }],
      explore: [{ name: "share-link", goal: "Share a deck", when: "test -d web" }],
    };
    const { h } = await builder(5, later);
    try {
      h.faux.setResponses([write("right"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const result = (await h.harness.snapshot(ResultDoc, h.root.id, context))?.value;
      expect(result).toMatchObject({ status: "done", tag: "ralph-1", skipped: ["check storybook (when: test -d web)", "charter share-link (when: test -d web)"] });
      const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
      expect(JSON.stringify(items)).not.toContain("Charter share-link");
      expect(h.faux.getPendingResponseCount()).toBe(0);
    } finally {
      await h.close();
    }
  });

  it("asks for the check once its when holds", async () => {
    const later = { ...rig, checks: [...rig.checks, { name: "web", command: "test -f web/ok", when: "test -d web" }] };
    const { h } = await builder(5, later);
    try {
      const mkdir = fauxAssistantMessage(fauxToolCall("bash", { command: "mkdir -p web && echo right > app.txt" }), { stopReason: "toolUse" });
      const fix = fauxAssistantMessage(fauxToolCall("bash", { command: "touch web/ok" }), { stopReason: "toolUse" });
      h.faux.setResponses([mkdir, review, fauxAssistantMessage("[]"), fauxAssistantMessage("done"), fix, review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "add the web directory" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
      expect(JSON.stringify(items)).toContain("The web check failed");
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done" });
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).not.toHaveProperty("skipped");
    } finally {
      await h.close();
    }
  });

  it("sends the builder back when the last review found blocking findings it did not fix, or when it changed files with bash after the review", async () => {
    const { h } = await builder(6);
    try {
      const finding = JSON.stringify([{ priority: "P1", confidence: 0.9, file: "app.txt", line: 1, problem: "says the wrong thing", fix: "say right" }]);
      const bash = (command: string) => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
      h.faux.setResponses([
        write("right"),
        review,
        fauxAssistantMessage(finding),
        // 所見を直さずに終わろうとする。
        fauxAssistantMessage("done"),
        review,
        fauxAssistantMessage("[]"),
        // review のあとに bash で書き換えて終わろうとする。
        bash("printf 'right\\n\\n' > app.txt && printf 'right\\n' > app.txt && echo extra > notes.txt"),
        fauxAssistantMessage("done"),
        review,
        fauxAssistantMessage("[]"),
        fauxAssistantMessage("done"),
      ]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const text = JSON.stringify((await h.root.entries({ order: "ascending" }, 1000, undefined, context)).items);
      expect(text).toContain("The last review found 1 blocking finding(s)");
      expect(text).toContain("You changed files after the last review");
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done", tag: "ralph-1" });
      expect(h.faux.getPendingResponseCount()).toBe(0);
    } finally {
      await h.close();
    }
  });

  it("does not count what the rig's own checks write into the worktree as the builder's change after its review", async () => {
    // 確かめが毎回変わるファイルを作業ツリーに書く。harness が流した確かめの書き込みで、builder を review に戻さない。
    const { h, router, sessionId } = await builder(5, { ...rig, checks: [{ name: "test", command: "date +%s%N > stamp.txt && grep -qx right app.txt" }] });
    try {
      h.faux.setResponses([write("right"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done", tag: "ralph-1" });
      // commit するのは review が見た作業ツリーで、確かめが書いたファイルは入らない。
      const { env } = await router.heavy(sessionId);
      expect((await sh(env, "git show --name-only --format= ralph-1", context)).output.trim()).toBe("app.txt");
      expect(h.faux.getPendingResponseCount()).toBe(0);
    } finally {
      await h.close();
    }
  });

  it("asks for a review of work the builder committed itself with bash, counting from the commit the run started at", async () => {
    const { h } = await builder(5);
    try {
      const bash = (command: string) => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
      h.faux.setResponses([
        write("right"),
        bash("echo TODO > stub.txt && git add -A && git -c user.name=x -c user.email=x@x commit -qm mine"),
        fauxAssistantMessage("done"),
        review,
        fauxAssistantMessage("[]"),
        fauxAssistantMessage("done"),
      ]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const text = JSON.stringify((await h.root.entries({ order: "ascending" }, 1000, undefined, context)).items);
      expect(text).toContain("You changed files after the last review. These files changed: app.txt, stub.txt.");
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done", tag: "ralph-1" });
    } finally {
      await h.close();
    }
  });

  it("lets a builder finish when the product the checks launched keeps writing into the worktree, and leaves those files out of the commit", async () => {
    const product = { ...rig, launch: { command: "while true; do date +%s%N > run.log; sleep 0.05; done", ready: "test -f run.log", timeoutSeconds: 10 }, probes: [{ name: "show", kind: "exec", command: "cat app.txt" }], playbook: [{ name: "says-right", probe: "show", expect: { exitCode: 0, contains: "right" } }] };
    const { h, router, sessionId } = await builder(6, product);
    try {
      h.faux.setResponses([write("right"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done", tag: "ralph-1" });
      expect(h.faux.getPendingResponseCount()).toBe(0);
      const { env } = await router.heavy(sessionId);
      expect((await sh(env, "git show --name-only --format= ralph-1", context)).output.trim()).toBe("app.txt");
    } finally {
      const { env } = await router.heavy(sessionId);
      await sh(env, `kill -TERM -- -$(cat ${runDir(env)}/product.pid) 2>/dev/null; true`, context);
      await h.close();
    }
  });

  it("records the tree the review started from, so what changes while the review runs still needs a review", async () => {
    const { h } = await builder(5);
    try {
      // review の子が走る間に、作業ツリーに書くものがある。
      const sneak = fauxAssistantMessage(fauxToolCall("bash", { command: "echo late > late.txt" }), { stopReason: "toolUse" });
      h.faux.setResponses([write("right"), review, sneak, fauxAssistantMessage("[]"), fauxAssistantMessage("done"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const text = JSON.stringify((await h.root.entries({ order: "ascending" }, 1000, undefined, context)).items);
      expect(text).toContain("Files changed while the review ran");
      expect(text).toContain("These files changed: late.txt.");
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done", tag: "ralph-1" });
      expect(h.faux.getPendingResponseCount()).toBe(0);
    } finally {
      await h.close();
    }
  });

  it("does not commit a tree whose last review left blocking findings, even when the builder keeps saying it is done", async () => {
    const { h, base } = await builder(6);
    try {
      const finding = JSON.stringify([{ priority: "P1", confidence: 0.9, file: "app.txt", line: 1, problem: "says the wrong thing" }]);
      h.faux.setResponses([write("right"), review, fauxAssistantMessage(finding), fauxAssistantMessage("done"), fauxAssistantMessage("done"), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const result = (await h.harness.snapshot(ResultDoc, h.root.id, context))?.value;
      expect(result).toMatchObject({ status: "failed", resetTo: base.sha });
      expect(String((result as { reason?: string }).reason)).toContain("review: The last review found 1 blocking finding(s)");
    } finally {
      await h.close();
    }
  });

  it("resets a failed run to the commit the harness recorded, even when the builder moved the tag", async () => {
    const { h, router, sessionId } = await builder(1);
    try {
      h.faux.setResponses([write("right"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const passed = (await h.harness.snapshot(ResultDoc, h.root.id, context))?.value as { sha?: string };
      expect(passed).toMatchObject({ status: "done", tag: "ralph-1" });
      // 次の run で、builder が review を経ない commit を積み、tag をそこへ動かしてから、落ちる状態で終える。
      const bash = (command: string) => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
      h.faux.setResponses([bash("echo hidden > hidden.txt && git add -A && git -c user.name=x -c user.email=x@x commit -qm sneaky && git tag -f ralph-1"), write("wrong"), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "now break it" }, context)).wait(context);
      await h.root.waitForIdle(context);
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "failed", resetTo: passed.sha });
      const { env } = await router.heavy(sessionId);
      expect((await sh(env, "git rev-parse HEAD", context)).output.trim()).toBe(passed.sha);
      expect(getOrThrow(await env.exists("hidden.txt", context))).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("starts counting again for a new run when the last run ended without afterRun, such as at the turn limit", async () => {
    const { h } = await builder(1);
    try {
      // 前の run は戻す回数を使い切り、同じ失敗を二回数えたまま、afterRun を経ずに終わった。
      await h.root.commit(async (tx) => {
        Object.assign(await tx.doc(RalphDoc, h.root.id), { continues: 1, signature: "old", repeats: 2, run: 999_999 });
      }, context);
      h.faux.setResponses([write("wrong"), fauxAssistantMessage("done"), write("right"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done", tag: "ralph-1" });
      expect(h.faux.getPendingResponseCount()).toBe(0);
    } finally {
      await h.close();
    }
  });

  it("resets the worktree left by a run that ended without afterRun, at the first tool round of the next run", async () => {
    const { h, router, sessionId } = await builder(5);
    try {
      h.faux.setResponses([write("right"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done", tag: "ralph-1" });
      // 次の run は turn の上限で落ち、書きかけのファイルを作業ツリーに残したまま afterRun を経ずに終わった。
      const { env } = await router.heavy(sessionId);
      await sh(env, "echo half > half.txt && echo broken > app.txt", context);
      await h.root.commit(async (tx) => {
        Object.assign(await tx.doc(RalphDoc, h.root.id), { run: 999_999, open: true });
      }, context);
      const note = fauxAssistantMessage(fauxToolCall("write", { path: "notes.txt", content: "more\n" }), { stopReason: "toolUse" });
      h.faux.setResponses([note, note, review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "add notes" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const text = JSON.stringify((await h.root.entries({ order: "ascending" }, 1000, undefined, context)).items);
      expect(text).toContain("the working tree was reset to the last passing commit");
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done", tag: "ralph-2" });
      expect((await sh(env, "git show --name-only --format= ralph-2", context)).output.trim()).toBe("notes.txt");
      expect(getOrThrow(await env.readTextFile("app.txt", context))).toBe("right\n");
      expect(getOrThrow(await env.exists("half.txt", context))).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("keeps the worktree of a run the sandbox interrupted, and tells the next run its changes are still there", async () => {
    const { h, router, sessionId } = await builder(5);
    try {
      h.faux.setResponses([write("right"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      // 次の run は一時間の作業を残したまま、sandbox との接続が切れて基盤の故障で終わった。
      const { env } = await router.heavy(sessionId);
      await sh(env, "echo work > half.txt", context);
      await h.root.commit(async (tx) => {
        Object.assign(await tx.doc(RalphDoc, h.root.id), { run: 999_999, open: true, interrupted: true });
      }, context);
      const note = fauxAssistantMessage(fauxToolCall("write", { path: "notes.txt", content: "more\n" }), { stopReason: "toolUse" });
      h.faux.setResponses([note, note, review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "add notes" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const text = JSON.stringify((await h.root.entries({ order: "ascending" }, 1000, undefined, context)).items);
      expect(text).toContain(INTERRUPTED_NOTE);
      expect(text).not.toContain("the working tree was reset to the last passing commit");
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done", tag: "ralph-2" });
      // 残っていた作業は、次の run の変更と一緒に commit される。
      expect((await sh(env, "git show --name-only --format= ralph-2 | sort", context)).output.trim()).toBe("half.txt\nnotes.txt");
      expect((await h.harness.snapshot(RalphDoc, h.root.id, context))?.interrupted).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  it("also resets that worktree when the next run answers before calling any tool", async () => {
    const { h, router, sessionId } = await builder(5);
    try {
      h.faux.setResponses([write("right"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const { env } = await router.heavy(sessionId);
      await sh(env, "echo half > half.txt", context);
      await h.root.commit(async (tx) => {
        Object.assign(await tx.doc(RalphDoc, h.root.id), { run: 999_999, open: true });
      }, context);
      const note = fauxAssistantMessage(fauxToolCall("write", { path: "notes.txt", content: "more\n" }), { stopReason: "toolUse" });
      h.faux.setResponses([fauxAssistantMessage("done"), note, review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "add notes" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const text = JSON.stringify((await h.root.entries({ order: "ascending" }, 1000, undefined, context)).items);
      expect(text).toContain("the working tree was reset to the last passing commit");
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done", tag: "ralph-2" });
      expect((await sh(env, "git show --name-only --format= ralph-2", context)).output.trim()).toBe("notes.txt");
      expect(getOrThrow(await env.exists("half.txt", context))).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("stops after the continue limit and resets the tree to the last passing commit", async () => {
    const { h, router, sessionId, base } = await builder(1);
    try {
      h.faux.setResponses([write("wrong"), fauxAssistantMessage("done"), write("still wrong"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const result = (await h.harness.snapshot(ResultDoc, h.root.id, context))?.value;
      expect(result).toMatchObject({ status: "failed", resetTo: base.sha });
      const { env } = await router.heavy(sessionId);
      expect(getOrThrow(await env.readTextFile("app.txt", context))).toBe("start\n");
    } finally {
      await h.close();
    }
  });

  it("sends the builder back until the product passes the fixed layer's playbook, not only the checks", async () => {
    // テストは通っても、起動した製品が動作確認の手順を通らなければ、仕上がったとみなさない。
    const playbook = { ...rig, checks: [{ name: "test", command: "true" }], probes: [{ name: "show", kind: "exec", command: "cat app.txt" }], playbook: [{ name: "says-works", probe: "show", expect: { exitCode: 0, contains: "works" } }] };
    const { h } = await builder(5, playbook);
    try {
      h.faux.setResponses([write("right"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done"), write("it works"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make the product work" }, context)).wait(context);
      await h.root.waitForIdle(context);
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done", tag: "ralph-1" });
      expect(h.faux.getPendingResponseCount()).toBe(0);
    } finally {
      await h.close();
    }
  });

  it("gives up on a failure that keeps coming back the same, and asks for a different approach the second time", async () => {
    expect(failureSignature(["test failed at 12:01 in run 7f3a9c2e"])).toBe(failureSignature(["test failed at 13:44 in run 0b1c2d3e4f"]));
    // 長い出力でも、所要時間の表示で字数が変わっただけなら同じ形にし、落ちた行が違えば別の形にする。
    const output = (ms: string, failing: string) => `The unit check failed (pnpm test) with exit 1\n${"ok passing line\n".repeat(400)}FAIL ${failing}\nAssertionError: expected 1 to be 2\nDuration ${ms}`;
    expect(failureSignature([output("5ms", "src/a.test.ts")])).toBe(failureSignature([output("1234ms", "src/a.test.ts")]));
    expect(failureSignature([output("5ms", "src/a.test.ts")])).not.toBe(failureSignature([output("5ms", "src/b.test.ts")]));
    const { h } = await builder(10);
    try {
      h.faux.setResponses([write("wrong"), ...Array.from({ length: SAME_FAILURE_LIMIT }, () => fauxAssistantMessage("done")), fauxAssistantMessage("unused")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      // 同じ形の失敗が三度目になったら、上限の十回を待たずに戻すのをやめる。
      expect(h.faux.getPendingResponseCount()).toBe(1);
      const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
      expect(JSON.stringify(items)).toContain("This is the same failure as last time");
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "failed" });
    } finally {
      await h.close();
    }
  });

  it("lets the builder run the checks and the end-to-end playbook whenever it wants, with the failures in the answer", async () => {
    const playbook = { ...rig, probes: [{ name: "show", kind: "exec", command: "cat app.txt" }], playbook: [{ name: "says-right", probe: "show", expect: { exitCode: 0, contains: "right" } }] };
    const { h } = await builder(5, playbook);
    const verify = fauxAssistantMessage(fauxToolCall("verify", {}), { stopReason: "toolUse" });
    try {
      h.faux.setResponses([verify, write("right"), verify, review, fauxAssistantMessage("[]"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
      const results = items
        .map((e) => e.model?.[0] as { role?: string; toolName?: string; isError?: boolean; content?: { text?: string }[] } | undefined)
        .filter((m) => m?.role === "toolResult" && m.toolName === "verify")
        .map((m) => ({ isError: m!.isError === true, text: (m!.content ?? []).map((c) => c.text ?? "").join("") }));
      expect(results[0]).toMatchObject({ isError: true });
      expect(results[0]!.text).toContain("The test check failed");
      expect(results[0]!.text).toContain("The playbook step says-right");
      expect(results[1]).toMatchObject({ isError: false });
      expect(results[1]!.text).toContain("Checks passed: test.");
      expect(results[1]!.text).toContain("Playbook passed: says-right.");
    } finally {
      await h.close();
    }
  });

  it("treats a product that does not start as a failed check, tells the builder why and resets to the last passing commit", async () => {
    const broken = { ...rig, checks: [{ name: "test", command: "true" }], launch: { command: "sleep 30", ready: "false", timeoutSeconds: 1 }, probes: [{ name: "show", kind: "exec", command: "cat app.txt" }], playbook: [{ name: "shows", probe: "show", expect: { exitCode: 0 } }] };
    const { h, router, sessionId, base } = await builder(1, broken);
    try {
      h.faux.setResponses([write("changed"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "change it" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
      expect(JSON.stringify(items)).toContain("the product did not start");
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "failed", resetTo: base.sha });
      const { env } = await router.heavy(sessionId);
      expect(getOrThrow(await env.readTextFile("app.txt", context))).toBe("start\n");
    } finally {
      await h.close();
    }
  });

  it("records a sandbox that stops answering as a fault of the sandbox, not of the code, and does not try to reset it", async () => {
    // 確かめが印のファイルを置いて sandbox の daemon を止める。その後は daemon を何度起こし直しても exec が断られる。
    // 本物の環境で exec が 403 になったときと同じ形。
    const marker = join(mkdtempSync(join(tmpdir(), "ralph-dead-")), "dead");
    const inner = new LocalDaemonProvider();
    const failing: SandboxProvider = {
      async claim(key, options) {
        const handle = await inner.claim(key, options);
        const original = await handle.daemonCommand();
        const guarded = `if [ -f ${marker} ]; then echo 'exec into formica-sandbox/p failed: Unexpected server response: 403' >&2; exit 1; fi; exec "$@"`;
        return { ...handle, daemonCommand: () => Promise.resolve(["sh", "-c", guarded, "sh", ...original]) };
      },
      pause: (key) => inner.pause(key),
      release: (key) => inner.release(key),
    };
    // 確かめは timeout の下で流れるので、timeout の親の daemon を止める。
    const dies = { ...rig, checks: [{ name: "test", command: `touch ${marker}; kill -9 $(ps -o ppid= -p $PPID)` }] };
    const { h } = await builder(1, dies, failing);
    try {
      h.faux.setResponses([write("changed"), review, fauxAssistantMessage("[]"), fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "change it" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const result = (await h.harness.snapshot(ResultDoc, h.root.id, context))?.value as { status?: string; infra?: boolean; reason?: string } | undefined;
      expect(result, JSON.stringify(result)).toMatchObject({ status: "failed", infra: true });
      expect(result?.reason).toContain("403");
      // 作業ツリーは同じ volume に残るので、次の run の始めに戻さない印を残す。
      expect((await h.harness.snapshot(RalphDoc, h.root.id, context))?.interrupted).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("keeps the builder working until it has walked the rig's charters in the browser and recorded them after its last change", async () => {
    process.env.FORMICA_CHROMIUM ??= execFileSync("sh", ["-c", "command -v chromium"], { encoding: "utf8" }).trim();
    const port = 20000 + Math.floor(Math.random() * 20000);
    const web = {
      ...rig,
      env: { PORT: String(port) },
      launch: { command: `node -e 'require("http").createServer((q, r) => r.end("<title>Shop</title><h1>" + require("fs").readFileSync("app.txt", "utf8") + "</h1>")).listen(${port}, "127.0.0.1")'`, ready: `curl -s -m 2 http://127.0.0.1:${port}/ | grep -q Shop`, timeoutSeconds: 20 },
      probes: [{ name: "web", kind: "browser", baseUrl: `http://127.0.0.1:${port}` }],
      explore: [{ name: "home-page", goal: "The home page shows what app.txt says" }],
    };
    const { h, router, sessionId } = await builder(5, web);
    try {
      h.faux.setResponses([
        write("right"),
        review,
        fauxAssistantMessage("[]"),
        // charter を歩かずに終わろうとする。Ralph は charter を示して戻す。
        fauxAssistantMessage("done"),
        fauxAssistantMessage(fauxToolCall("browser", { action: "open", url: "/" }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("browser", { action: "screenshot", name: "home" }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("record_exploration", { charter: "home-page", verdict: "passed", observed: "The heading reads right, as app.txt says.", screenshots: ["home"] }), { stopReason: "toolUse" }),
        // 歩き回ったあとに bash で書き換えて終わろうとする。前の記録は今の作業ツリーのものではないので、charter に戻される。
        fauxAssistantMessage(fauxToolCall("bash", { command: "echo footer > footer.txt" }), { stopReason: "toolUse" }),
        review,
        fauxAssistantMessage("[]"),
        fauxAssistantMessage("done"),
        fauxAssistantMessage(fauxToolCall("browser", { action: "screenshot", name: "home-again" }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("record_exploration", { charter: "home-page", verdict: "passed", observed: "The heading still reads right.", screenshots: ["home-again"] }), { stopReason: "toolUse" }),
        fauxAssistantMessage("done"),
      ]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
      const text = JSON.stringify(items);
      expect(text.split("Charter home-page: The home page shows what app.txt says").length - 1).toBe(2);
      // スクショはモデルに画像として返る。
      expect(text).toContain('"type":"image"');
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done" });
    } finally {
      // 起動した製品とブラウザを止める。
      const { env } = await router.heavy(sessionId);
      await browse(env, { action: "close" }, browserTarget(web as never), context);
      await sh(env, `kill -TERM -- -$(cat ${runDir(env)}/product.pid) 2>/dev/null; true`, context);
      await h.close();
    }
  }, 120_000);

  it("asks for walk_charters, which walks every charter at the same time, one helper with its own browser each, and counts what they recorded", async () => {
    process.env.FORMICA_CHROMIUM ??= execFileSync("sh", ["-c", "command -v chromium"], { encoding: "utf8" }).trim();
    const port = 20000 + Math.floor(Math.random() * 20000);
    const web = {
      ...rig,
      env: { PORT: String(port) },
      launch: { command: `node -e 'require("http").createServer((q, r) => r.end("<title>Shop</title><h1>" + require("fs").readFileSync("app.txt", "utf8") + "</h1>")).listen(${port}, "127.0.0.1")'`, ready: `curl -s -m 2 http://127.0.0.1:${port}/ | grep -q Shop`, timeoutSeconds: 20 },
      probes: [{ name: "web", kind: "browser", baseUrl: `http://127.0.0.1:${port}` }],
      explore: [
        { name: "home-page", goal: "The home page shows what app.txt says" },
        { name: "title", goal: "The tab title reads Shop" },
      ],
    };
    const { h, router, sessionId } = await builder(5, web, undefined, [createSubagentExtension()]);
    // 子は、任された charter を自分の会話の中身から読み、ブラウザで開いてスクショを撮り、記録して答える。二つの子が並んで流れるので、
    // どの子がどの応答を受けても同じに動くよう、応答は子の会話の中身から決める。
    const walker = (c: unknown) => {
      const messages = (c as { messages: { role: string }[] }).messages;
      const brief = JSON.stringify(messages.find((m) => m.role === "user"));
      const charter = brief.includes("Charter title") ? "title" : "home-page";
      const step = messages.filter((m) => m.role === "toolResult").length;
      if (step === 0) return fauxAssistantMessage(fauxToolCall("browser", { action: "open", url: "/" }), { stopReason: "toolUse" });
      if (step === 1) return fauxAssistantMessage(fauxToolCall("browser", { action: "screenshot", name: charter }), { stopReason: "toolUse" });
      if (step === 2) return fauxAssistantMessage(fauxToolCall("record_exploration", { charter, verdict: "passed", observed: `Walked ${charter} and it looks right.`, screenshots: [charter] }), { stopReason: "toolUse" });
      return fauxAssistantMessage(`walked ${charter}`);
    };
    try {
      h.faux.setResponses([
        write("right"),
        review,
        fauxAssistantMessage("[]"),
        // charter を歩かずに終わろうとする。Ralph は二つの charter を示し、subagent に分けるよう言う。
        fauxAssistantMessage("done"),
        // 製品を自分で起動してから、charter ごとに subagent を一つの応答で頼む。
        fauxAssistantMessage(fauxToolCall("browser", { action: "open", url: "/" }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("walk_charters", { charters: ["home-page", "title"], context: "No sign-in is needed." }), { stopReason: "toolUse" }),
        ...Array.from({ length: 8 }, () => walker),
        fauxAssistantMessage("done"),
        fauxAssistantMessage("done"),
      ]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
      const text = JSON.stringify(items);
      expect(text).toContain("call it once with home-page, title");
      expect(text).toContain("## Charter home-page\\nwalked home-page");
      // charter は一度だけ示される。子の記録で、二つとも歩いたと数えられた。
      expect(text.split("Charter title: The tab title reads Shop\\nTake").length - 1).toBe(1);
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done" });
      // 子のスクショは、それぞれの子のブラウザの置き場にある。
      const { env } = await router.heavy(sessionId);
      const shots = (await sh(env, `ls -d ${browserDir(env.cwd)}-c*/shots/*.png`, context)).output.trim().split("\n").sort();
      expect(shots).toHaveLength(2);
      expect(new Set(shots.map((s) => s.replace(/\/shots\/.*$/, ""))).size).toBe(2);
    } finally {
      const { env } = await router.heavy(sessionId);
      const scopes = (await sh(env, `ls -d ${browserDir(env.cwd)}-c* 2>/dev/null | sed 's|.*-||'; true`, context)).output.trim().split("\n").filter((s) => s !== "");
      for (const scope of [undefined, ...scopes]) await browse(env, { action: "close" }, { ...browserTarget(web as never), ...(scope === undefined ? {} : { scope }) }, context);
      await sh(env, `kill -TERM -- -$(cat ${runDir(env)}/product.pid) 2>/dev/null; true`, context);
      await h.close();
    }
  }, 180_000);
});

describe("treeFingerprint", () => {
  it("is the last commit's tree when nothing changed, and changes for edits to tracked files that .gitignore matches", async () => {
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const { env } = await router.heavy(`fp-${Math.random().toString(36).slice(2)}`);
    await sh(env, "git init -q . && mkdir dist && echo 'dist/' > .gitignore && echo one > dist/app.js && echo a > a.txt && git add . && git add -f dist/app.js && git -c user.name=x -c user.email=x@x commit -qm base", context);
    const head = (await sh(env, "git rev-parse HEAD^{tree}", context)).output.trim();
    expect(await treeFingerprint(env, context)).toBe(head);
    await sh(env, "echo two > dist/app.js", context);
    const changed = await treeFingerprint(env, context);
    expect(changed).not.toBe(head);
    // 同じ大きさで同じ秒に書き換えても、中身から取り直す。
    await sh(env, "echo tw0 > dist/app.js", context);
    expect(await treeFingerprint(env, context)).not.toBe(changed);
  });
});

describe("review over a run", () => {
  it("splits a wide change across reviewers that run together, then reviews only what changed since, and skips a review when nothing changed", async () => {
    const { h } = await builder(5);
    try {
      const prompts: string[] = [];
      const answer = (text: string) => (c: unknown) => {
        prompts.push(JSON.stringify(c));
        return fauxAssistantMessage(text);
      };
      const bash = (command: string) => fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
      const files = ["api/server/a.go", "api/server/b.go", "api/server/c.go", "ui/src/a.ts", "ui/src/b.ts", "ui/src/c.ts", "docs/guide/a.md", "docs/guide/b.md", "docs/guide/c.md"];
      const finding = JSON.stringify([{ priority: "P1", confidence: 0.9, file: "api/server/a.go", line: 1, problem: "returns a stub" }]);
      h.faux.setResponses([
        bash(`echo right > app.txt && for f in ${files.join(" ")}; do mkdir -p $(dirname $f) && echo one > $f; done`),
        review,
        answer(finding),
        answer("[]"),
        answer("[]"),
        bash("echo two > api/server/a.go"),
        review,
        answer("[]"),
        review,
        fauxAssistantMessage("done"),
      ]);
      await (await h.root.submit({ type: "input", content: "make app.txt say right" }, context)).wait(context);
      await h.root.waitForIdle(context);
      const results = (await h.root.entries({ order: "ascending" }, 1000, undefined, context)).items
        .filter((entry) => ToolResultEntry.is(entry))
        .map((entry) => entry.model?.[0] as { toolName: string; content: { text: string }[]; details?: { reviewers?: number; blocking?: number } })
        .filter((m) => m.toolName === "review");
      // 一回目は三つの領域を三つの子が同時に見る。どの子も自分のファイルだけを見るよう頼まれる。
      expect(results[0]?.details).toMatchObject({ reviewers: 3, blocking: 1 });
      const first = prompts.slice(0, 3);
      for (const p of first) expect(p).toContain("Other reviewers cover the other files");
      expect(first.filter((p) => p.includes("ui/src/a.ts"))).toHaveLength(1);
      // 二回目は前の review からの差分だけを、一つの子が見て、前の直すべき所見が直ったかも確かめる。
      expect(results[1]?.details).toMatchObject({ reviewers: 1, blocking: 0 });
      expect(prompts[3]).toContain("An earlier review in this run already reviewed the working tree");
      expect(prompts[3]).toContain("api/server/a.go:1 returns a stub");
      expect(prompts[3]).not.toContain("Other reviewers");
      // 三回目は何も変わっていないので、子を作らずに前の結果を返す。
      expect(results[2]?.content[0]?.text).toContain("Nothing changed since the last review");
      expect(prompts).toHaveLength(4);
      expect((await h.harness.snapshot(ResultDoc, h.root.id, context))?.value).toMatchObject({ status: "done" });
      expect(h.faux.getPendingResponseCount()).toBe(0);
    } finally {
      await h.close();
    }
  }, 60_000);
});
