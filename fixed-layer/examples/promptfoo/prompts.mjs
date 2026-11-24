// Promptfoo の prompt。役割が実際に読む指示を system に置き、試す入力を user に置く。judge と QA は固定層の
// prompts/<role>.md を、triage は harness の既定の指示をそのまま読むので、役割の prompt を変えるとここで試すものも変わる。
// 答えの形だけは試すために決める。本番の役割はツールで答えるので、その代わりに JSON で答えさせる。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

export function instructions(role) {
  if (role === "judge" || role === "qa") return readFileSync(here(`../prompts/${role}.md`), "utf8").trim();
  if (role === "triage") {
    const source = readFileSync(here("../../../packages/harness/src/roles/prompts.ts"), "utf8");
    const found = /triage: config\(\s*"((?:[^"\\]|\\.)*)"/.exec(source);
    if (found === null) throw new Error("The triage instructions were not found in prompts.ts");
    return JSON.parse(`"${found[1]}"`);
  }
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
  (vars) => `Instead of calling propose_candidate, answer with JSON only: {"propose": true|false, "kind": "...", "reason": "..."}.\n\nEvent:\n${vars.event}`,
);

export const qa = chat("qa", (vars) => `Instead of calling append_scenario, answer with the Gherkin feature only.\n\nSpec:\n${vars.spec}`);
