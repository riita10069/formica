import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { MemoryObjectStore, type SessionDirectory } from "@formica/core";
import { GitHubClient } from "@formica/connectors";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { createRemoteReplyTask } from "../src/remote.ts";
import { pmRole } from "../src/roles/pm.ts";
import { slackPostFacts } from "../src/roles/spec.ts";
import { FakeClock } from "./clock.ts";

const HOUR = 60 * 60 * 1000;

describe("PM の時間割", { timeout: 30_000 }, () => {
  // Slack が無ければ、週の進捗は頼まない。頼むと PM は投稿先を探して断られ続ける (riita10069/formica#16)。
  it.each([true, false])("毎朝の計画と週に一度の進捗を、眠って待つ task が決まった時刻に頼む (Slack あり: %s)", async (withSlack) => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    // 2026-11-26 は木曜。例の決まりでは、朝の計画は毎日 0 時、進捗は金曜の 0 時。
    const clock = new FakeClock(Date.UTC(2026, 10, 26, 12, 0, 0));
    const asked: { at: number; text: string }[] = [];
    const faux = fauxProvider({ provider: "faux-pm" });
    faux.setResponses(
      Array.from({ length: 20 }, () => (ctx: { messages: Message[] }) => {
        const last = [...ctx.messages].reverse().find((m) => m.role === "user");
        const text = typeof last?.content === "string" ? last.content : (last?.content ?? []).map((c) => ("text" in c ? c.text : "")).join("");
        // context の extension が付ける <acp> の目印を外し、時間割の頼みだけを数える。見回りの頼みは別の task が出す。
        const kind = /^(Morning planning|Weekly progress):/.exec(text.replace(/<acp[^>]*>[^<]*<\/acp>\n?/g, ""))?.[1];
        if (kind !== undefined) asked.push({ at: clock.now(), text: kind });
        return fauxAssistantMessage("Nothing to do.");
      }),
    );
    const models = createModels();
    models.setProvider(faux.provider);
    const services = { sessionId: "pm", directory: { create: () => Promise.resolve(), send: () => Promise.resolve() } as unknown as SessionDirectory };
    const role = pmRole({
      models,
      model: { provider: "faux-pm", modelId: faux.getModel().id },
      rules: () => exampleRules,
      policy: () => policy,
      objects: new MemoryObjectStore(),
      configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) },
      identity: { login: "formica-pm[bot]", github: new GitHubClient({ baseUrl: "http://127.0.0.1:9", token: () => Promise.resolve("t") }), git: { baseUrl: "http://127.0.0.1:9", token: () => Promise.resolve("t") } },
      now: clock.now,
      setTimer: clock.setTimer,
      ...(withSlack ? { slack: { postMessage: () => Promise.resolve({ ts: "1.0" }) } } : {}),
    } as never);
    const opened = await role.open({ sessionId: "pm", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
    const settle = async () => {
      for (let i = 0; i < 40; i++) {
        const wake = opened.harness.wake();
        if (wake === undefined || wake.active || (wake.at !== undefined && wake.at <= clock.now())) opened.harness.resume();
        await new Promise((r) => setTimeout(r, 5));
      }
    };
    try {
      await settle();
      expect(asked).toEqual([]);
      // 金曜の 0 時を過ぎると、朝の計画と週の進捗がそれぞれ一度だけ届く。
      clock.advance(12 * HOUR + 60_000);
      await settle();
      expect(asked.map((a) => a.text).sort()).toEqual(withSlack ? ["Morning planning", "Weekly progress"] : ["Morning planning"]);
      // 土曜の 0 時には朝の計画だけが届き、進捗は次の金曜まで来ない。
      clock.advance(24 * HOUR);
      await settle();
      expect(asked.slice(withSlack ? 2 : 1).map((a) => a.text)).toEqual(["Morning planning"]);
      // 頼みは決まった時刻を過ぎてから届く。
      for (const a of asked) expect(new Date(a.at).getUTCHours()).toBe(0);
    } finally {
      await opened.harness.close(context);
    }
  });

  it("Slack の進捗は前の進捗から一週間近く空いたときだけ、新しいスレッドに書かせる", () => {
    const now = Date.UTC(2026, 10, 27);
    const record = { threads: ["C1:1.0"], lastProgressAt: now - 3 * 24 * HOUR };
    expect(slackPostFacts(record, { channel: "C1", purpose: "progress" }, now)).toBe("The progress for this week was already posted.");
    expect(slackPostFacts({ ...record, lastProgressAt: now - 6.5 * 24 * HOUR }, { channel: "C1", purpose: "progress" }, now)).toEqual({ involvedThread: false, weeklyProgress: true, consultation: false });
    expect(slackPostFacts({ ...record, lastProgressAt: 0 }, { channel: "C1", purpose: "progress", threadTs: "1.0" }, now)).toBe("Progress and consultations start a new thread.");
    // 返信は formica が関わったスレッドにだけ書ける。
    expect(slackPostFacts(record, { channel: "C1", purpose: "reply", threadTs: "1.0" }, now)).toEqual({ involvedThread: true, weeklyProgress: false, consultation: false });
    expect(slackPostFacts(record, { channel: "C1", purpose: "reply", threadTs: "2.0" }, now)).toBe("formica takes no part in that thread.");
  });
});
