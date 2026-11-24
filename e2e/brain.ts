import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

/**
 * 偽のモデル。どの役割の会話かを system prompt から見分け、決まった手順で道具を呼ぶ。本物のモデルの代わりに、
 * formica の仕組みが最後まで動くかだけを確かめるため、判断はしない。
 */
type Step = ReturnType<typeof fauxAssistantMessage>;
const call = (name: string, args: Record<string, unknown>): Step => fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: "toolUse" });
const say = (text: string): Step => fauxAssistantMessage(text);

const SEARCH_CLI = `const products = require("./products.json");

const [command, ...args] = process.argv.slice(2);
if (command === "list") {
  for (const product of products) console.log(product.name);
  process.exit(0);
}
if (command === "search") {
  const query = (args[0] ?? "").toLowerCase();
  for (const product of products) if (product.name.toLowerCase().includes(query)) console.log(product.name);
  process.exit(0);
}
console.error(\`unknown command: \${command}\`);
process.exit(1);
`;

const SCENARIO = `Feature: Product search
  Scenario: Search finds products by part of their name
    Then searching for "shoe" shows "running shoe"
`;

export interface BrainLog {
  readonly calls: { role: string; tool: string }[];
}

function textOf(message: Message | undefined): string {
  if (message === undefined) return "";
  if (typeof message.content === "string") return message.content;
  return (message.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("");
}

export function createBrain(log: BrainLog) {
  return (context: { messages: Message[] }): Step => {
    const all = JSON.stringify(context.messages);
    const lastUser = context.messages.map((m) => m.role).lastIndexOf("user");
    // context の extension が付ける <acp> の目印は、モデルが範囲を指すためのもので、依頼の文ではない。
    const prompt = textOf(context.messages[lastUser]).replace(/<acp[^>]*>[^<]*<\/acp>\n?/g, "");
    const done = context.messages.slice(lastUser + 1).filter((m) => m.role === "toolResult").length;
    const role = all.includes("You review the current changes")
      ? "review"
      : all.includes("You are formica's triage")
        ? "triage"
        : all.includes("You are formica's product manager")
          ? "pm"
          : all.includes("You are formica's QA")
            ? "qa"
            : all.includes("You are formica's planner")
              ? "planner"
              : all.includes("You are formica's builder")
                ? "builder"
                : all.includes("You are formica's judge")
                  ? "judge"
                  : "unknown";
    if (process.env.FORMICA_E2E_DEBUG !== undefined) {
      const results = context.messages.slice(lastUser + 1).filter((m) => m.role === "toolResult").map((m) => textOf(m).slice(0, 200));
      console.log(`[brain] ${role} done=${done} prompt=${prompt.slice(0, 120).replace(/\n/g, " ")} results=${JSON.stringify(results)}`);
    }
    const step = script(role, prompt, done);
    const tool = (step.content as { type: string; name?: string }[]).find((c) => c.type === "toolCall")?.name;
    if (tool !== undefined) log.calls.push({ role, tool });
    return step;
  };
}

function script(role: string, prompt: string, done: number): Step {
  switch (role) {
    case "review":
      return say("[]");
    case "triage": {
      const id = /id=(\S+)/.exec(prompt)?.[1];
      if (!prompt.includes("github.issues.opened") || id === undefined) return say("Nothing to do.");
      if (done === 0) return call("propose_candidate", { kind: "feature", title: "Add product search", summary: "A trusted person asked for searching products by name.", eventIds: [id] });
      return say("Proposed.");
    }
    case "pm": {
      if (!prompt.startsWith("New feature candidate")) return say("Noted.");
      const key = /candidate (\S+):/.exec(prompt)?.[1] ?? "unknown";
      const steps = [
        call("backlog_add", { key, kind: "feature", title: "Add product search", summary: "Search products by part of their name", repo: "acme/shop", issue: 1 }),
        call("write_spec", {
          key,
          repo: "acme/shop",
          userStories: ["As a clerk, I type part of a product name and see the matching products."],
          requirements: ["The CLI has a search command that prints every product whose name contains the query, one per line."],
          successCriteria: ["Searching finds every matching product and nothing else."],
          touches: ["cli.js"],
        }),
        call("dispatch", { key }),
      ];
      return steps[done] ?? say("Dispatched.");
    }
    case "qa": {
      const steps = [
        call("append_scenario", { name: "search", gherkin: SCENARIO }),
        call("append_steps", { name: "search", steps: [{ pattern: '^searching for "(.*)" shows "(.*)"$', probe: "search", args: ["$1"], expect: { contains: "$2" } }] }),
      ];
      return steps[done] ?? say("Scenarios written.");
    }
    case "planner": {
      if (done === 0) return call("read", { path: "cli.js" });
      if (done === 1) return call("write_plan", { items: [{ title: "Add a search command", detail: "Add `search <query>` to cli.js printing matching product names." }] });
      return say("Planned.");
    }
    case "builder": {
      const steps = [call("read", { path: "cli.js" }), call("write", { path: "cli.js", content: SEARCH_CLI }), call("review", {})];
      return steps[done] ?? say("The item is done.");
    }
    case "judge": {
      if (done === 0) return call("run_scenarios", {});
      return say("All scenarios were observed to hold.");
    }
    default:
      return say("ok");
  }
}
