// Promptfoo の prompt。役割が実際に読む指示を system に置き、試す入力を user に置く。judge と QA と triage は固定層の
// prompts/<role>.md を読むので、役割の prompt を変えるとここで試すものも変わる。製品のリポジトリの .formica でも同じ置き場にある。
// 答えの形だけは試すために決める。本番の役割はツールで答えるので、その代わりに JSON で答えさせる。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

export function instructions(role) {
  if (["judge", "qa", "triage", "judge-colleague", "qa-colleague"].includes(role)) return readFileSync(here(`../prompts/${role}.md`), "utf8").trim();
  throw new Error(`No prompt for ${role}`);
}

const chat = (role, task) => (context) => [
  { role: "system", content: instructions(role) },
  { role: "user", content: task(context.vars) },
];

export const judge = chat(
  "judge",
  (vars) =>
    `Instead of calling record_verdict, answer with JSON only: {"satisfied": true|false, "reason": "..."}.\n\nScenario:\n${vars.scenario}\n\nObservations:\n${vars.observations}`,
);

export const triage = chat(
  "triage",
  (vars) => `Instead of calling mark_triaged or any other tool, answer with JSON only: {"triage": true|false, "kind": "...", "reason": "..."}.\n\nNotification:\n${vars.event}`,
);

export const qa = chat("qa", (vars) => `Instead of calling append_scenario, answer with the Gherkin feature only.\n\nSpec:\n${vars.spec}`);

// judge と QA の役割の会話は、知らせを受けて作業を始めるかを決める。道具の代わりに、呼ぶ道具の名前を JSON で答えさせる。
const colleague = (role) =>
  chat(role, (vars) => `Instead of calling a tool, answer with JSON only: {"call": "<the tool you would call, or none>", "reason": "..."}.\n\n${vars.notice}`);
export const judgeColleague = colleague("judge-colleague");
export const qaColleague = colleague("qa-colleague");
