import { Connection } from "@temporalio/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { temporalWaits } from "../src/waits.ts";

afterEach(() => vi.restoreAllMocks());

describe("temporalWaits", () => {
  it("つなげなかった接続を覚えず、次の呼び出しでつなぎ直す", async () => {
    const connect = vi.spyOn(Connection, "connect").mockRejectedValue(new Error("the frontend is moving"));
    const waits = temporalWaits({ address: "temporal:7233" }, "pm", "pm");
    await expect(waits.start("human:acme/shop#8", 60, { kind: "unanswered", repo: "acme/shop", number: 8, hours: 1 })).rejects.toThrow("the frontend is moving");
    await expect(waits.settle("human:acme/shop#8", "pm")).rejects.toThrow("the frontend is moving");
    expect(connect).toHaveBeenCalledTimes(2);
  });
});
