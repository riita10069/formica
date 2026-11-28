import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { historyFromJSON } from "@temporalio/common/lib/proto-utils";
import { Worker } from "@temporalio/worker";
import { describe, expect, it } from "vitest";

const workflowsPath = fileURLToPath(new URL("../src/workflows.ts", import.meta.url));
const history = (name: string) => historyFromJSON(JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), "utf8")));

describe("reading the histories of the previous version again", () => {
  // session-before-repo-patch.json は a9c326e の workflow のコードで記録した履歴。新しい dispatcher の repo 付きの知らせを前の版の
  // worker が処理し、止めて、続けて、仕事を一回して止めた。dispatcher は二つの Pod を順に入れ替えるので、新しいコードは
  // こうした履歴を食い違いなく読み直せなければならない。
  it("replays a session that the previous version drove through a repo notice, a pause, a resume and a stop", async () => {
    await expect(Worker.runReplayHistory({ workflowsPath }, history("session-before-repo-patch.json"), "session:pm-acme-shop-1-1")).resolves.toBeUndefined();
  }, 60_000);

  // 同じ履歴から、印を書く park が試し直しを使い切って落ちたものと、印を外す park の最中に pause が届いたものを作った。どちらも
  // a9c326e の workflow のコードでは読み直せる。前の版は一度だけ書いて待ちに入った。
  it("replays a session whose park failed, and one paused while the resume was unparking it, as the previous version ran them", async () => {
    for (const name of ["session-park-failed-before-patch.json", "session-paused-while-unparking-before-patch.json"]) {
      await expect(Worker.runReplayHistory({ workflowsPath }, history(name), "session:pm-acme-shop-1-1"), name).resolves.toBeUndefined();
    }
  }, 120_000);
});

