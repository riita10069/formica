import { describe, expect, it } from "vitest";
import { patrol, type SessionOps } from "../src/ops.ts";

/** Temporal を立てずに、見張りが役割ごとに何を知らせるかを確かめるための偽の運用者の操作。 */
function fakeOps(stuck: { sessionId: string; reason: string }[], failed: string[], broken = false): SessionOps {
  return {
    stuck: () => (broken ? Promise.reject(new Error("describe failed")) : Promise.resolve(stuck)),
    search: () => Promise.resolve(failed.map((sessionId) => ({ sessionId, status: "Failed", startedAt: new Date(0) }))),
  } as unknown as SessionOps;
}

describe("patrol", () => {
  it("一つの役割の見張りが落ちても、後ろの役割の stuck と失敗を知らせる", async () => {
    const told: string[] = [];
    const logged: string[] = [];
    const ops = (role: string) => (role === "builder" ? fakeOps([], [], true) : fakeOps([{ sessionId: `${role}-1`, reason: "no heartbeat for 999 s" }], [`${role}-2`]));
    const sent = await patrol(ops, ["builder", "judge"], (input) => (told.push(input.requestId), Promise.resolve()), {
      thresholdMs: 1,
      known: () => Promise.resolve(true),
      log: (message) => void logged.push(message),
    });
    expect(sent).toBe(2);
    expect(told).toEqual(["patrol:stuck:judge-1:no", "patrol:failed:judge-2"]);
    expect(logged).toEqual(["patrolling a role failed"]);
  });

  it("Aurora にその役割の session として無いものは知らせない", async () => {
    const told: string[] = [];
    const ops = () => fakeOps([{ sessionId: "judge", reason: "retried 9 times" }, { sessionId: "builder-7", reason: "retried 9 times" }], ["judge", "builder-8"]);
    await patrol(ops, ["builder"], (input) => (told.push(input.content), Promise.resolve()), {
      thresholdMs: 1,
      known: (role, sessionId) => Promise.resolve(sessionId.startsWith(`${role}-`)),
    });
    expect(told).toHaveLength(2);
    expect(told.every((c) => c.includes("builder-7") || c.includes("builder-8"))).toBe(true);
  });
});
