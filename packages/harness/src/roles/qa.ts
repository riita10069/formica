import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { AstBuilder, GherkinClassicTokenMatcher, Parser } from "@cucumber/gherkin";
import { IdGenerator } from "@cucumber/messages";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { ObjectStore } from "@formica/core";
import { RequestDoc, ResultDoc } from "../docs.ts";
import type { RoleRuntime } from "../worker.ts";
import { asSession, openRole, type RoleDeps } from "./common.ts";

/** Gherkin を読み、Feature と Scenario の名前を返す。読めなければ投げる。 */
export function parseFeature(text: string): { feature: string; scenarios: string[] } {
  const parser = new Parser(new AstBuilder(IdGenerator.uuid()), new GherkinClassicTokenMatcher());
  const document = parser.parse(text);
  const feature = document.feature;
  if (feature === undefined) throw new Error("The text has no Feature");
  const scenarios = feature.children.flatMap((child) => (child.scenario === undefined ? [] : [child.scenario.name]));
  if (scenarios.length === 0) throw new Error("The feature has no Scenario");
  return { feature: feature.name, scenarios };
}

export interface StepDefinition {
  /** step の文に当てる正規表現。捕まえた値が probe の引数になる。 */
  readonly pattern: string;
  readonly probe: string;
  readonly args?: readonly string[];
  readonly expect?: { readonly contains?: string; readonly status?: number; readonly exitCode?: number };
}

/**
 * 依頼に付いてきた holdout の置き場。task ごとに分け、反応からの回帰 scenario は regression に置く。依頼した側が置き場を選べるのは
 * この二つの下だけで、採点用の置き場には、採点する process が自分で開いた QA しか書けない。
 */
export function prefixFrom(data: Record<string, unknown> | undefined, scoring = false): string | undefined {
  const prefix = typeof data?.scenarioPrefix === "string" ? data.scenarioPrefix : "holdout/regression/";
  if (prefix.includes("..") || !prefix.endsWith("/")) return undefined;
  if (/^holdout\/(tasks|regression)\//.test(prefix)) return prefix;
  if (scoring && prefix.startsWith("holdout/scoring/")) return prefix;
  return undefined;
}

/**
 * scenario の名前を置き場ごとに一度だけ使えるよう、名前の印を上書きしない書き込みで取る。judge の判定は scenario の名前で
 * 引くので、同じ名前が二つあると、片方の判定がもう片方を覆う。QA は holdout を読めないので、既にある名前を読んで確かめる代わりに
 * 印を置く。取れなかった名前があれば、それを返す。
 */
export async function reserveScenarioNames(holdout: ObjectStore, prefix: string, names: readonly string[]): Promise<string | undefined> {
  const seen = new Set<string>();
  for (const scenario of names) {
    if (seen.has(scenario)) return scenario;
    seen.add(scenario);
  }
  for (const scenario of names) {
    const key = `${prefix}names/${createHash("sha256").update(scenario).digest("hex")}`;
    if (!(await holdout.putIfAbsent(key, scenario))) return scenario;
  }
  return undefined;
}

const name = (value: string) => value.replace(/[^\w.-]+/g, "-").slice(0, 80);

/**
 * QA の役割。spec と vision から受け入れの scenario を Gherkin で書き、step definition と一緒に holdout に足す。
 * 足すだけで、消すことも直すこともしない。holdout の書き込みは上書きしない書き込みだけなので、既にある名前には書けない。
 */
export function qaRole(deps: RoleDeps): RoleRuntime {
  return {
    role: "qa",
    async open(session, context: Context) {
      const holdout = deps.holdout;
      if (holdout === undefined) throw new Error("QA needs the holdout store");
      const appendScenario = defineTool({
        name: "append_scenario",
        description: "Add one Gherkin feature with its scenarios to the holdout. Existing files are never overwritten.",
        parameters: obj({ name: str({ minLength: 1 }), gherkin: str({ minLength: 1 }) }),
        execute: async (args, api, ctx) => {
          let parsed: ReturnType<typeof parseFeature>;
          try {
            parsed = parseFeature(args.gherkin);
          } catch (error) {
            return { output: [{ type: "text", text: `Not valid Gherkin: ${(error as Error).message}` }], isError: true };
          }
          const prefix = prefixFrom((await api.snapshot(RequestDoc, api.conversationId, ctx))?.data, deps.scoringQa === true);
          if (prefix === undefined) return { output: [{ type: "text", text: "This request names a place QA may not write to." }], isError: true };
          const key = `${prefix}${name(args.name)}.feature`;
          const taken = await reserveScenarioNames(holdout, prefix, parsed.scenarios);
          if (taken !== undefined) {
            return { output: [{ type: "text", text: `A scenario named "${taken}" already exists here; give every scenario a new name.` }], isError: true };
          }
          if (!(await holdout.putIfAbsent(key, args.gherkin))) {
            return { output: [{ type: "text", text: `${key} already exists; choose a new name. The holdout only grows.` }], isError: true };
          }
          await api.commit(async (tx) => {
            const result = await tx.doc(ResultDoc, api.conversationId);
            result.value.scenarioPrefix = prefix;
            result.value.scenarios = Number(result.value.scenarios ?? 0) + parsed.scenarios.length;
          }, ctx);
          return { output: [{ type: "text", text: `Added ${parsed.scenarios.length} scenario(s) as ${key}.` }] };
        },
      });
      const appendSteps = defineTool({
        name: "append_steps",
        description: "Add step definitions that map step text to a rig probe and the expected observation.",
        parameters: obj({
          name: str({ minLength: 1 }),
          steps: arr(
            obj({
              pattern: str(),
              probe: str(),
              args: opt(arr(str())),
              expect: opt(obj({ contains: opt(str()), status: opt(str()), exitCode: opt(str()) })),
            }),
            { minItems: 1 },
          ),
        }),
        execute: async (args, api, ctx) => {
          for (const step of args.steps) {
            try {
              new RegExp(step.pattern);
            } catch {
              return { output: [{ type: "text", text: `Invalid pattern: ${step.pattern}` }], isError: true };
            }
          }
          const steps: StepDefinition[] = args.steps.map((s) => ({
            pattern: s.pattern,
            probe: s.probe,
            ...(s.args === undefined ? {} : { args: s.args }),
            ...(s.expect === undefined
              ? {}
              : {
                  expect: {
                    ...(s.expect.contains === undefined ? {} : { contains: s.expect.contains }),
                    ...(s.expect.status === undefined ? {} : { status: Number(s.expect.status) }),
                    ...(s.expect.exitCode === undefined ? {} : { exitCode: Number(s.expect.exitCode) }),
                  },
                }),
          }));
          const prefix = prefixFrom((await api.snapshot(RequestDoc, api.conversationId, ctx))?.data, deps.scoringQa === true);
          if (prefix === undefined) return { output: [{ type: "text", text: "This request names a place QA may not write to." }], isError: true };
          const key = `${prefix}${name(args.name)}.steps.json`;
          if (!(await holdout.putIfAbsent(key, JSON.stringify({ steps })))) {
            return { output: [{ type: "text", text: `${key} already exists; choose a new name.` }], isError: true };
          }
          return { output: [{ type: "text", text: `Added ${steps.length} step definition(s) as ${key}.` }] };
        },
      });
      const opened = await openRole(
        session,
        deps,
        { role: "qa", loop: "inner", defaultMode: "light", extensions: [defineExtension({ name: "formica.qa", tools: [appendScenario, appendSteps] })], maxTurns: 40 },
        context,
      );
      return asSession(opened);
    },
  };
}
