import { ApplicationFailure } from "@temporalio/common";
import { MailboxIdTakenError } from "@formica/storage-postgres";
import { describe, expect, it } from "vitest";
import { controlActivities } from "../src/orchestrated.ts";

/** Aurora を立てずに、期限と定期実行の知らせが mailbox の誤りをどう扱うかを確かめる偽の session の一覧。 */
const directory = (send: () => Promise<boolean>, parked: string[] = []) => ({
  get: (sessionId: string) => Promise.resolve({ sessionId, role: (sessionId.startsWith("builder") ? "builder" : "pm") as "pm", status: "open" as const }),
  send,
  park: (sessionId: string) => (parked.push(sessionId), Promise.resolve()),
});

describe("期限と定期実行の知らせ", () => {
  it("同じ宛先の同じ id が別の中身で取られていれば、試し直しても変わらないので、試し直さない失敗にする", async () => {
    const control = controlActivities(directory(() => Promise.reject(new MailboxIdTakenError("control:schedule:pm-morning", "pm"))), "pm");
    const failure = await control.notify({ sessionId: "pm", requestId: "schedule:pm-morning", content: "plan the day" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApplicationFailure);
    expect((failure as ApplicationFailure).nonRetryable).toBe(true);
    expect((failure as ApplicationFailure).type).toBe("MailboxIdTaken");
  });

  it("ほかの誤りは、そのまま投げて Temporal に試し直させる", async () => {
    const control = controlActivities(directory(() => Promise.reject(new Error("the database is away"))), "pm");
    const failure = await control.notify({ sessionId: "pm", requestId: "schedule:pm-morning", content: "plan the day" }).catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(ApplicationFailure);
    expect(String(failure)).toContain("the database is away");
  });

  it("新しく書けば sent、同じ知らせがもうあれば duplicate を返す", async () => {
    const input = { sessionId: "pm", requestId: "schedule:pm-morning", content: "plan the day" };
    expect(await controlActivities(directory(() => Promise.resolve(true)), "pm").notify(input)).toBe("sent");
    expect(await controlActivities(directory(() => Promise.resolve(false)), "pm").notify(input)).toBe("duplicate");
  });

  it("止められたか落ちた session に印を付けるのは、その task queue の役割の session だけ", async () => {
    const parked: string[] = [];
    const control = controlActivities(directory(() => Promise.resolve(true), parked), "pm");
    await control.park({ sessionId: "pm-acme-shop-1-1" });
    expect(parked).toEqual(["pm-acme-shop-1-1"]);
    const failure = await control.park({ sessionId: "builder-acme-shop-1-1" }).catch((error: unknown) => error);
    expect((failure as ApplicationFailure).type).toBe("ForeignSession");
    expect(parked).toEqual(["pm-acme-shop-1-1"]);
  });
});
