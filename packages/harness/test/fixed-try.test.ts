import { createServer, type AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { afterEach, describe, expect, it } from "vitest";
import { sh } from "../src/checks.ts";
import { changesRig, triedMark, tryRig } from "../src/fixed-try.ts";

const routers: SandboxRouter[] = [];
afterEach(async () => {
  for (const r of routers.splice(0)) await r.close(context);
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

describe("固定層の PR の rig を流す", { timeout: 60_000 }, () => {
  it("製品の rig か playbook を変える PR だけを流す", () => {
    expect(changesRig("acme/shop", [".formica/rigs/acme__shop.json"])).toBe(true);
    expect(changesRig("acme/shop", [".formica/playbooks/acme__shop/manual/a.md"])).toBe(true);
    expect(changesRig("acme/shop", [".formica/rigs/acme__other.json", ".formica/vision.md", "src/a.ts"])).toBe(false);
  });

  it("PR の head の .formica から rig と playbook の file を読んで流し、通ったものと落ちたものを書く", async () => {
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const { env } = await router.heavy(`fixed-${Math.random().toString(36).slice(2)}`);
    const port = await freePort();
    const rig = {
      name: "shop",
      pool: "node",
      setup: ["echo set > setup.txt"],
      env: { PORT: String(port) },
      files: ["e2e/hello.sh"],
      checks: [
        { name: "unit", command: "test -f setup.txt" },
        { name: "lint", command: "echo lint failed; exit 3" },
      ],
      launch: { command: `node -e 'require("http").createServer((q, r) => r.end("ok")).listen(Number(process.env.PORT))'`, ready: `curl -s -m 2 http://127.0.0.1:${port}/ | grep -q ok`, timeoutSeconds: 20 },
      probes: [
        { name: "api", kind: "http", baseUrl: `http://127.0.0.1:${port}` },
        { name: "hello", kind: "exec", command: 'sh "$FORMICA_PLAYBOOK/e2e/hello.sh"' },
      ],
      playbook: [
        { name: "health", probe: "api", args: ["/"], expect: { status: 200, contains: "ok" } },
        { name: "hello", probe: "hello", expect: { exitCode: 0, contains: "hello from the playbook" } },
        { name: "later", probe: "api", args: ["/"], expect: { status: 200 }, when: "test -f not-yet.txt" },
      ],
    };
    const script = "echo hello from the playbook";
    const written = [
      await env.writeFile(`${env.cwd}/.formica/rigs/acme__shop.json`, JSON.stringify(rig), context),
      await env.writeFile(`${env.cwd}/.formica/playbooks/acme__shop/e2e/hello.sh`, script, context),
    ];
    expect(written.every((w) => w.ok)).toBe(true);
    const tried = await tryRig(env, "acme/shop", "a".repeat(40), context);
    await sh(env, `pkill -f 'listen(Number(process.env.PORT))' || true`, context);
    expect(tried.body.startsWith(triedMark("a".repeat(40)))).toBe(true);
    expect(tried.passed).toBe(false);
    expect(tried.body).toContain("- unit: passed (`test -f setup.txt`)");
    expect(tried.body).toContain("- lint: failed with exit 3");
    expect(tried.body).toContain("lint failed");
    expect(tried.body).toContain("Playbook steps: 2 of 2 passed.");
    expect(tried.body).toContain("playbook step later (when: test -f not-yet.txt)");
  });

  it("head に rig が無ければ、そう書いて投げる", async () => {
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const { env } = await router.heavy(`fixed-${Math.random().toString(36).slice(2)}`);
    await expect(tryRig(env, "acme/shop", "b".repeat(40), context)).rejects.toThrow(".formica/rigs/acme__shop.json is missing");
  });
});

describe("judge の残りの turn", () => {
  it("上限の 30 turn 前から、判定を書き切るよう知らせる", async () => {
    const { judgeTurnNote, JUDGE_MAX_TURNS } = await import("../src/roles/judge.ts");
    expect(judgeTurnNote(100)).toBeUndefined();
    expect(judgeTurnNote(JUDGE_MAX_TURNS - 30)).toContain("30 are left");
    expect(judgeTurnNote(JUDGE_MAX_TURNS + 3)).toContain("0 are left");
    expect(judgeTurnNote(JUDGE_MAX_TURNS - 30)).toContain("leave a charter you did not walk unrecorded");
  });

  it("続きの run がある間は、歩いていない charter と見ていない scenario を記録させない", async () => {
    const { judgeTurnNote, JUDGE_MAX_TURNS, JUDGE_WRAP_UP_TURNS } = await import("../src/roles/judge.ts");
    const note = judgeTurnNote(JUDGE_MAX_TURNS - 10, JUDGE_MAX_TURNS, JUDGE_WRAP_UP_TURNS, true);
    expect(note).toContain("Do not record a charter you have not walked");
    expect(note).not.toContain("record_review");
  });

  it("続きを頼む文は、記録の無い charter と、最終確認を流し直さないことを書く", async () => {
    const { judgeResumeNote } = await import("../src/roles/judge.ts");
    const note = judgeResumeNote({ charters: ["first-visit", "share-link", "permissions"], explored: { "first-visit": { verdict: "passed" } }, checksPassed: true, total: 20, satisfied: 17 });
    expect(note).toContain("Charters not recorded yet: share-link, permissions.");
    expect(note).toContain("do not run it again");
    expect(note).toContain("17 satisfied of 20");
    expect(judgeResumeNote({})).toContain("run_final_checks has not run yet");
  });

  it("今の run の turn は、上限で止める runtime の数を読む", async () => {
    const { judgeRunTurns } = await import("../src/roles/judge.ts");
    // 一つの turn に道具の結果が幾つも付いても、entry の数ではなく runtime の turn の数を読む。
    expect(judgeRunTurns({ run: { turns: 185 } })).toBe(185);
    expect(judgeRunTurns({})).toBe(0);
    expect(judgeRunTurns(undefined)).toBe(0);
  });

  it("判定の無い scenario を残して答えた run は、判定を書き終えていないとみなす", async () => {
    const { judgeResumeNote, unfinishedEvaluation } = await import("../src/roles/judge.ts");
    expect(unfinishedEvaluation({ total: 20, satisfied: 12, unrecorded: 8 })).toBe(true);
    // scenario を一度も流さずに答えた run も、書き終えていない。
    expect(unfinishedEvaluation({ checksPassed: true })).toBe(true);
    expect(unfinishedEvaluation({ total: 20, satisfied: 12, unrecorded: 0 })).toBe(false);
    // unrecorded を書く前の版の結果は、書き終えたものとして読む。
    expect(unfinishedEvaluation({ total: 20, satisfied: 20 })).toBe(false);
    // judge が歩かなかった charter は、build の誤りとして builder に返さず、続きで歩かせる。歩いて落ちた charter は済とする。
    expect(unfinishedEvaluation({ total: 12, satisfied: 12, unrecorded: 0, charters: ["share-link", "design-dark-ja"], explored: { "share-link": { verdict: "passed" } } })).toBe(true);
    expect(unfinishedEvaluation({ total: 12, satisfied: 12, unrecorded: 0, charters: ["share-link", "design-dark-ja"], explored: { "share-link": { verdict: "passed" }, "design-dark-ja": { verdict: "failed" } } })).toBe(false);
    expect(judgeResumeNote({}, "unfinished")).toContain("ended before you recorded a verdict for every scenario");
    expect(judgeResumeNote({})).toContain("reached its turn limit");
  });

  it("同じ head に始めた回数を数え、古い head から落とす", async () => {
    const { HEAD_ATTEMPTS, withAttempt } = await import("../src/roles/judge.ts");
    let attempts = withAttempt(undefined, "fixed:acme/shop#4@a");
    attempts = withAttempt(attempts, "fixed:acme/shop#4@a");
    expect(attempts["fixed:acme/shop#4@a"]).toBe(HEAD_ATTEMPTS);
    for (let i = 0; i < 120; i++) attempts = withAttempt(attempts, `review:acme/shop#${i}@b`);
    expect(Object.keys(attempts)).toHaveLength(100);
    expect(attempts["fixed:acme/shop#4@a"]).toBeUndefined();
    expect(attempts["review:acme/shop#119@b"]).toBe(1);
  });

  it("諦めた head の知らせは、judge が書いたまま誰も書き換えていない印があれば書き直さない", async () => {
    const { GAVE_UP_MARK, noteGaveUp } = await import("../src/roles/judge.ts");
    const judge = "formica-judge[bot]";
    const posted: { body: string; commitId?: string }[] = [];
    const reviews: { user: { login: string }; commit_id: string; state: string; body: string; edited?: boolean }[] = [];
    const github = {
      listReviews: () => Promise.resolve(reviews),
      createReview: (_repo: string, _number: number, review: { body: string; commitId?: string }) => {
        posted.push(review);
        reviews.push({ user: { login: judge }, commit_id: review.commitId ?? "", state: "COMMENTED", body: review.body });
        return Promise.resolve({});
      },
    };
    const note = () => noteGaveUp(github as never, judge, "acme/shop", 7, "a".repeat(40), GAVE_UP_MARK, "stopped", true);
    await note();
    await note();
    expect(posted).toEqual([{ event: "COMMENT", body: `${GAVE_UP_MARK}\nstopped`, commitId: "a".repeat(40) }]);
    // 書き込める人が書き換えた印は数えず、書き直す。
    reviews[0]!.edited = true;
    await note();
    expect(posted).toHaveLength(2);
    // 信頼ポリシーが書き込みを断るなら、書かない。
    await noteGaveUp(github as never, judge, "acme/shop", 7, "b".repeat(40), GAVE_UP_MARK, "stopped", false);
    expect(posted).toHaveLength(2);
  });

  it("採点の memo は、前の版の commit の文字列も読む", async () => {
    const { reviewMemo } = await import("../src/roles/judge.ts");
    expect(reviewMemo("abc", "def")).toEqual({ sha: "abc", resumes: 0 });
    expect(reviewMemo({ sha: "abc", resumes: 1, data: { repo: "a/b" } }, "def")).toEqual({ sha: "abc", resumes: 1, data: { repo: "a/b" } });
    expect(reviewMemo(null, "def")).toEqual({ sha: "def", resumes: 0 });
  });
});
