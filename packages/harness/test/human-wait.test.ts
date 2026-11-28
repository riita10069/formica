import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { describe, expect, it } from "vitest";
import type { RoleDeps } from "../src/roles/common.ts";
import { humanWaitKey, humanWaitTools } from "../src/roles/pm.ts";

describe("PM が人の答えを期限付きで待つ道具", () => {
  it("Issue ごとの key で期限を始め、答えが来たら止める。許されないリポジトリでは何もしない", async () => {
    const started: [string, number, unknown][] = [];
    const settled: string[] = [];
    const deps = {
      waits: (role: string) => {
        expect(role).toBe("pm");
        return {
          start: (key: string, seconds: number, notice: unknown) => (started.push([key, seconds, notice]), Promise.resolve(started.length > 1 ? ("already waiting" as const) : ("started" as const))),
          settle: (key: string) => (settled.push(key), Promise.resolve("settled" as const)),
        };
      },
    } as unknown as RoleDeps;
    const { waitForHuman, stopWaiting } = humanWaitTools(deps, (repo) => (repo === "acme/shop" ? undefined : `${repo} is not on the allowlist.`));
    const first = await waitForHuman.execute({ repo: "acme/shop", number: 8, hours: 48 }, {} as never, BACKGROUND_CONTEXT);
    expect(JSON.stringify(first)).toContain("Waiting up to 48 hours");
    expect(started[0]![0]).toBe(humanWaitKey("acme/shop", 8));
    expect(started[0]![1]).toBe(48 * 3600);
    // 期限の知らせは種類と値だけを運び、文は dispatcher が formica のコードで作る。
    expect(started[0]![2]).toEqual({ kind: "unanswered", repo: "acme/shop", number: 8, hours: 48 });
    expect(JSON.stringify(await waitForHuman.execute({ repo: "acme/shop", number: 8, hours: 48 }, {} as never, BACKGROUND_CONTEXT))).toContain("already waiting");
    expect(JSON.stringify(await stopWaiting.execute({ repo: "acme/shop", number: 8 }, {} as never, BACKGROUND_CONTEXT))).toContain("Stopped waiting");
    expect(settled).toEqual([humanWaitKey("acme/shop", 8)]);
    expect((await waitForHuman.execute({ repo: "evil/repo", number: 1, hours: 1 }, {} as never, BACKGROUND_CONTEXT)).isError).toBe(true);
  });

  it("Temporal につながらない process では、待てないと答える", async () => {
    const { waitForHuman } = humanWaitTools({} as RoleDeps, () => undefined);
    const result = await waitForHuman.execute({ repo: "acme/shop", number: 8, hours: 1 }, {} as never, BACKGROUND_CONTEXT);
    expect(result.isError).toBe(true);
  });
});
