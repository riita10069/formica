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

/**
 * builder の最初の版。list は残すので単体の確かめは通るが、検索は名前の全体が合うものしか出さないので、scenario の
 * 「shoe で running shoe が出る」は通らない。judge が changes requested を付け、builder が同じ branch で直す流れを通すため。
 */
const EXACT_SEARCH_CLI = SEARCH_CLI.replace("product.name.toLowerCase().includes(query)", "product.name.toLowerCase() === query");

/** PM が低い確信度の plan を受けて spec に足す要件。planner の作業の session は、spec にこれがあれば高い確信度で立てる。 */
const CLARIFIED = "Matching ignores letter case.";

const SPEC = (heard: { repo: string; number: number }) => ({
  repo: heard.repo,
  number: heard.number,
  title: "Add product search",
  userStories: ["As a clerk, I type part of a product name and see the matching products."],
  requirements: ["The CLI has a search command that prints every product whose name contains the query, one per line."],
  successCriteria: ["Searching finds every matching product and nothing else."],
  // 固定層の例の lint/spec.rego は、雛形の節をすべて求める。
  intent: "Clerks find a product without scrolling the whole catalog.",
  boundaries: { always: ["Keep the existing commands working."], askFirst: ["Changing the format of the product data."], never: ["Add a network dependency."] },
});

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
    // 役割の会話は「working as a colleague」の指示で、作業の session は設定の版の指示で動く。
    const colleague = all.includes("working as a colleague");
    const role = all.includes("You review the current changes")
      ? "review"
      : all.includes("You are formica's triage")
        ? "triage"
        : all.includes("You are formica's product manager")
          ? "pm"
          : all.includes("You are formica's QA")
            ? colleague ? "qa" : "qa-desk"
            : all.includes("You are formica's planner")
              ? colleague ? "planner" : "planner-desk"
              : all.includes("You are formica's builder")
                ? colleague ? "builder" : "builder-desk"
                : all.includes("You are formica's judge")
                  ? colleague ? "judge" : "judge-desk"
                  : "unknown";
    if (process.env.FORMICA_E2E_DEBUG !== undefined) {
      const results = context.messages.slice(lastUser + 1).filter((m) => m.role === "toolResult").map((m) => textOf(m).slice(0, 200));
      console.log(`[brain] ${role} done=${done} prompt=${prompt.slice(0, 120).replace(/\n/g, " ")} results=${JSON.stringify(results)}`);
    }
    // builder の作業の session は、judge の講評を直す依頼のときだけ plan に「Address the review」の項目を持つ。
    const step = script(role, prompt, done, all.includes("Address the review by"), all.includes(CLARIFIED));
    const tool = (step.content as { type: string; name?: string }[]).find((c) => c.type === "toolCall")?.name;
    if (tool !== undefined) log.calls.push({ role, tool });
    return step;
  };
}

/** 知らせの文から、どの Issue か PR の、どの動きかを読む。 */
function notice(prompt: string): { type: string; number: number; repo: string; label?: string } | undefined {
  const match = /GitHub notification \S+: (\S+) on (?:issue|pull request) #(\d+) in (\S+) by \S+?(?: \(label (\S+)\))?\.\n/.exec(prompt);
  if (match === null) return undefined;
  return { type: match[1]!, number: Number(match[2]), repo: match[3]!, ...(match[4] === undefined ? {} : { label: match[4] }) };
}

function script(role: string, prompt: string, done: number, revising: boolean, clarified: boolean): Step {
  const heard = notice(prompt);
  switch (role) {
    case "review":
      return say("[]");
    case "triage": {
      if (heard?.type !== "github.issues.opened") return say("Nothing to do.");
      if (done === 0) return call("mark_triaged", { repo: heard.repo, number: heard.number, kind: "feature" });
      return say("Triaged.");
    }
    case "pm": {
      // planner が低い確信度で戻した Issue は、足りないことを spec に足して書き直す。書き直すと合図が外れ、planner が立て直す。
      if (heard?.type === "github.issues.labeled" && heard.label === "formica:low-confidence") {
        return done === 0 ? call("write_spec", { ...SPEC(heard), requirements: [...SPEC(heard).requirements, CLARIFIED] }) : say("Clarified.");
      }
      if (heard?.type !== "github.issues.labeled" || heard.label !== "formica:triaged") return say("Noted.");
      const spec = SPEC(heard);
      // 最初は受け入れ条件を Gherkin で書こうとする。write_spec が断り、PM は条件を外して書き直す。
      const steps = [
        call("write_spec", { ...spec, successCriteria: ["Given the catalog, when a clerk searches for shoe, then the running shoe is listed."] }),
        call("write_spec", spec),
        call("mark_ready", { repo: heard.repo, number: heard.number }),
      ];
      return steps[done] ?? say("Ready.");
    }
    case "qa": {
      if (heard?.label !== "formica:planned") return say("Noted.");
      return done === 0 ? call("write_scenarios", { repo: heard.repo, number: heard.number }) : say("Writing scenarios.");
    }
    case "qa-desk": {
      const steps = [
        call("append_scenario", { name: "search", gherkin: SCENARIO }),
        call("append_steps", { name: "search", steps: [{ pattern: '^searching for "(.*)" shows "(.*)"$', probe: "search", args: ["$1"], expect: { contains: "$2" } }] }),
      ];
      return steps[done] ?? say("Scenarios written.");
    }
    case "planner": {
      // PM が spec を書き直して低い確信度の合図を外したら、立て直す。
      const replan = heard?.type === "github.issues.unlabeled" && heard.label === "formica:low-confidence";
      if (heard?.label !== "formica:ready" && !replan) return say("Noted.");
      return done === 0 ? call("make_plan", { repo: heard.repo, number: heard.number }) : say("Planning.");
    }
    case "planner-desk": {
      if (done === 0) return call("read", { path: "cli.js" });
      // spec が大文字と小文字の扱いを決めていなければ、低い確信度で PM に戻す。
      if (done === 1)
        return call("write_plan", {
          items: [{ title: "Add a search command", detail: "Add `search <query>` to cli.js printing matching product names." }],
          confidence: clarified ? "high" : "low",
          ...(clarified ? {} : { gaps: ["whether matching ignores letter case"] }),
        });
      return say("Planned.");
    }
    case "builder": {
      // plan と scenario のどちらの合図が後に来ても、そろった方の知らせで Issue を取る。
      if (heard?.label === "formica:planned" || heard?.label === "formica:scenarios") return done === 0 ? call("start_issue", { repo: heard.repo, number: heard.number }) : say("Working on it.");
      if (heard?.type === "github.pull_request_review.changes_requested") return done === 0 ? call("revise_pull_request", { repo: heard.repo, number: heard.number }) : say("Revising.");
      return say("Noted.");
    }
    case "builder-desk": {
      const steps = [call("read", { path: "cli.js" }), call("write", { path: "cli.js", content: revising ? SEARCH_CLI : EXACT_SEARCH_CLI }), call("review", {})];
      return steps[done] ?? say("The item is done.");
    }
    case "judge": {
      if (heard?.type !== "github.pr_comment.created" && heard?.type !== "github.pull_request.synchronize") return say("Noted.");
      return done === 0 ? call("review_pull_request", { repo: heard.repo, number: heard.number }) : say("Reviewing.");
    }
    case "judge-desk": {
      const steps = [call("run_scenarios", {}), call("run_final_checks", {}), call("read", { path: "cli.js" }), call("record_review", { tenets: "upheld", reasons: ["The change adds a search command and touches nothing else."] })];
      return steps[done] ?? say("All scenarios were observed to hold, nothing is broken and the tenets are upheld.");
    }
    default:
      return say("ok");
  }
}
