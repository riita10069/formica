import { parseTaskPrefix, scoringPrefix, taskPrefix } from "../holdout.ts";
import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { AstBuilder, GherkinClassicTokenMatcher, Parser } from "@cucumber/gherkin";
import { IdGenerator } from "@cucumber/messages";
import { defineDoc, defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import { parseRigManifest, textOf, type ObjectStore, type Probe, type RigManifest } from "@formica/core";
import { sh, tail } from "../checks.ts";
import { RequestDoc, ResultDoc } from "../docs.ts";
import type { RoleRuntime } from "../worker.ts";
import { asSession, openRole, type RoleDeps } from "./common.ts";
import type { StepDefinition } from "./qa.ts";

export interface ScenarioText {
  readonly name: string;
  readonly steps: readonly string[];
}

export function scenariosOf(gherkin: string): ScenarioText[] {
  const document = new Parser(new AstBuilder(IdGenerator.uuid()), new GherkinClassicTokenMatcher()).parse(gherkin);
  return (document.feature?.children ?? []).flatMap((child) =>
    child.scenario === undefined ? [] : [{ name: child.scenario.name, steps: child.scenario.steps.map((s) => s.text) }],
  );
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** rig の probe を一回動かす。exec は引数を引用して埋め、http は sandbox の中の curl で取りに行く。 */
export async function runProbe(env: ExecutionEnv, probe: Probe, args: readonly string[], context: Context) {
  if (probe.kind === "exec") {
    const command = probe.command.replace(/\{(\d+)\}/g, (_m, i: string) => quote(args[Number(i)] ?? ""));
    const result = await sh(env, command, context);
    return { exitCode: result.exitCode, status: undefined, output: result.output };
  }
  const url = `${probe.baseUrl.replace(/\/$/, "")}${args[0] ?? "/"}`;
  // 応答の置き場は呼び出しごとに mktemp で作り、並んで走る probe と取り合わない。
  const result = await sh(env, `out=$(mktemp); curl -s -o "$out" -w '%{http_code}' ${quote(url)}; echo; cat "$out"; rm -f "$out"`, context);
  const [status, ...body] = result.output.split("\n");
  return { exitCode: result.exitCode, status: Number(status), output: body.join("\n") };
}

const QUOTES = `"'\u201c\u201d\u2018\u2019\``;

/** 文面を、大文字小文字、空白、引用符の違いを越えて見つける正規表現にする。 */
function loosely(fragment: string): RegExp {
  const words = fragment
    .split(/\s+/)
    .map((word) => word.replace(new RegExp(`[${QUOTES}]`, "g"), ""))
    .filter((word) => word !== "")
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`[${QUOTES}]?${words.join(`[\\s${QUOTES}]*\\s[\\s${QUOTES}]*`)}[${QUOTES}]?`, "gi");
}

/** step の文の中の引用した値。scenario の具体的な値は、言い換えた講評の中にも残りやすい。 */
const quotedValues = (step: string): string[] => [...step.matchAll(new RegExp(`[${QUOTES}]([^${QUOTES}]+)[${QUOTES}]`, "g"))].map((m) => m[1]!.trim());

/**
 * 講評から scenario の文面を取り除く。judge は scenario を読めるが、builder に文面が渡ると holdout が成り立たない。
 * scenario の名前、step の文、step の中の引用した値、step definition が期待する値を、大文字小文字と空白と引用符の違いを越えて消す。
 */
export function scrub(text: string, scenarios: readonly ScenarioText[], expected: readonly string[] = []): string {
  const fragments = scenarios.flatMap((s) => [s.name, ...s.steps]).filter((f) => f.trim().length >= 8);
  const values = [...scenarios.flatMap((s) => s.steps.flatMap(quotedValues)), ...expected].filter((v) => v.trim().length >= 2);
  let out = text;
  for (const fragment of fragments.sort((a, b) => b.length - a.length)) out = out.replace(loosely(fragment), "[scenario text removed]");
  for (const value of values.sort((a, b) => b.length - a.length)) out = out.replace(loosely(value), "[value removed]");
  return out;
}

/**
 * step definition が scenario の文から取り出す値と、それを埋めた probe の引数と期待値。引用符の外の値も、probe の出力に
 * そのまま返ってくることがあるので、講評から消す対象に入れる。
 */
export function stepValues(scenarios: readonly ScenarioText[], steps: readonly StepDefinition[]): string[] {
  const out = new Set<string>();
  for (const scenario of scenarios) {
    for (const text of scenario.steps) {
      for (const definition of steps) {
        let match: RegExpExecArray | null;
        try {
          match = new RegExp(definition.pattern).exec(text);
        } catch {
          continue;
        }
        if (match === null) continue;
        const captured = match.slice(1).filter((v): v is string => v !== undefined);
        const fill = (value: string) => value.replace(/\$(\d+)/g, (_m, i: string) => captured[Number(i) - 1] ?? "");
        for (const value of captured) out.add(value);
        for (const arg of definition.args ?? []) out.add(fill(arg));
        if (definition.expect?.contains !== undefined) out.add(fill(definition.expect.contains));
      }
    }
  }
  return [...out].filter((v) => v.trim() !== "");
}

/** judge の会話の判定。scenario の名前を鍵に持つので、依頼した側には返さない。 */
export const VerdictDoc = defineDoc<{ verdicts: Record<string, Verdict>; undecided: string[] }>({
  kind: "formica.judge-verdicts",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ verdicts: {}, undecided: [] }),
  checkpointWhen: () => true,
});

/**
 * judge が使う rig。rig は固定層に属し、probe は judge が製品を観察する道具なので、依頼に付いてきた rig は使わず、
 * scenario の置き場の task の key からリポジトリを決めて固定層から読む。依頼した側が probe を書き換えて、judge に見えるものを
 * 都合よく変えられないようにする。固定層の無い手元のテストでだけ、依頼の rig を使う。
 */
export async function rigOf(fixed: ObjectStore | undefined, prefix: string, requested: unknown): Promise<RigManifest> {
  if (fixed === undefined) return parseRigManifest(requested);
  const repo = parseTaskPrefix(prefix)?.repo;
  if (repo === undefined) throw new Error(`The scenarios at ${prefix} name no repository`);
  const raw = textOf(await fixed.get(`rigs/${repo.replace("/", "__")}.json`));
  if (raw === undefined) throw new Error(`No rig for ${repo} in the fixed layer`);
  return parseRigManifest(JSON.parse(raw));
}

export interface StepOutcome {
  readonly scenario: string;
  readonly result: "passed" | "failed" | "undecided";
  readonly reason: string;
}

/**
 * step definition のある step を probe で確かめる。どの step も定義があり、どれも期待どおりなら passed、一つでも外れれば failed、
 * 定義の無い step が残れば undecided。judge と、Outer Loop の採否のための回帰 scenario の判定が同じやり方を使う。
 */
export async function runDefinedSteps(
  env: ExecutionEnv,
  rig: RigManifest,
  scenarios: readonly ScenarioText[],
  steps: readonly StepDefinition[],
  context: Context,
): Promise<StepOutcome[]> {
  const outcomes: StepOutcome[] = [];
  for (const scenario of scenarios) {
    let undecided = false;
    let failure: string | undefined;
    for (const text of scenario.steps) {
      const definition = steps.find((s) => new RegExp(s.pattern).test(text));
      if (definition === undefined) {
        undecided = true;
        continue;
      }
      const probe = rig.probes.find((p) => p.name === definition.probe);
      if (probe === undefined) {
        failure = `the rig has no probe named ${definition.probe}`;
        break;
      }
      const captured = new RegExp(definition.pattern).exec(text)!.slice(1);
      const fill = (value: string) => value.replace(/\$(\d+)/g, (_m, i: string) => captured[Number(i) - 1] ?? "");
      const args = (definition.args ?? captured.map((_, i) => `$${i + 1}`)).map(fill);
      const observed = await runProbe(env, probe, args, context);
      const expect = definition.expect ?? {};
      const exitOk = expect.exitCode === undefined ? probe.kind !== "exec" || observed.exitCode === 0 : observed.exitCode === expect.exitCode;
      const statusOk = expect.status === undefined || observed.status === expect.status;
      const containsOk = expect.contains === undefined || observed.output.includes(fill(expect.contains));
      if (!(exitOk && statusOk && containsOk)) {
        failure = `the ${probe.name} probe observed exit ${observed.exitCode}${observed.status === undefined ? "" : `, status ${observed.status}`}, output: ${tail(observed.output, 300)}`;
        break;
      }
    }
    outcomes.push({ scenario: scenario.name, result: failure !== undefined ? "failed" : undecided ? "undecided" : "passed", reason: failure ?? "" });
  }
  return outcomes;
}

/**
 * judge が依頼に従って読む scenario の置き場。読ませてよいのは task と回帰の置き場だけで、採点用の置き場を名指されても読まない。
 * 評価される候補は評価の schema の judge に依頼を出せるので、名指すだけで採点用の scenario を読ませられてしまう。
 */
export function judgePrefix(asked: unknown): string {
  return typeof asked === "string" && !asked.includes("..") && /^holdout\/(tasks|regression)\/.+\/$/.test(asked) ? asked : "holdout/none/";
}

/**
 * 観察した失敗の理由を、builder に返す講評の形にする。残すのは probe の名前だけ。製品の出力も exit code も HTTP の status も
 * builder の作った製品が決めるので、probe に渡した scenario の値を文字の符号や数に変えて載せれば、scrub の照らし合わせを
 * すり抜けて holdout の値を builder に運べる。probe の名前は固定層の rig から来るので、scenario の値を運ばない。
 */
export function critiqueReason(reason: string): string {
  const probe = /^the (\S+) probe /.exec(reason)?.[1];
  return probe === undefined ? "a step did not observe what the scenario expects" : `the ${probe} probe did not observe what the scenario expects`;
}

/**
 * rig の launch で製品を起動し、ready の検査が通るまで待つ。judge と、Outer の回帰を確かめる採点する Job が同じやり方で起動する。
 */
export async function launchProduct(env: ExecutionEnv, rig: RigManifest, ctx: Context): Promise<void> {
  if (rig.launch === undefined) return;
  const log = `/tmp/formica-launch-${randomUUID()}.log`;
  await sh(env, `nohup sh -c ${quote(rig.launch.command)} > ${log} 2>&1 &`, ctx);
  if (rig.launch.ready === undefined) return;
  const deadline = Date.now() + (rig.launch.timeoutSeconds ?? 60) * 1000;
  while ((await sh(env, rig.launch.ready, ctx)).exitCode !== 0) {
    if (Date.now() > deadline) throw new Error(`The product did not become ready: ${tail((await sh(env, `cat ${log}`, ctx)).output, 1000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** holdout の置き場から scenario と step definition を読む。 */
export async function loadScenarios(holdout: ObjectStore, prefix: string): Promise<{ scenarios: ScenarioText[]; steps: StepDefinition[] }> {
  const scenarios: ScenarioText[] = [];
  const steps: StepDefinition[] = [];
  const names = new Map<string, number>();
  for (const key of await holdout.list(prefix)) {
    const text = textOf(await holdout.get(key)) ?? "";
    // 判定は名前で引くので、同じ名前の scenario には番号を足し、どれも別々に判定する。QA は同じ名前を書かないが、読む側でも重ねない。
    if (key.endsWith(".feature"))
      for (const scenario of scenariosOf(text)) {
        const count = (names.get(scenario.name) ?? 0) + 1;
        names.set(scenario.name, count);
        scenarios.push(count === 1 ? scenario : { ...scenario, name: `${scenario.name} (${count})` });
      }
    else if (key.endsWith(".steps.json")) steps.push(...(JSON.parse(text) as { steps: StepDefinition[] }).steps);
  }
  return { scenarios, steps };
}

export type Verdict = {
  satisfied: boolean;
  reason: string;
  /** step definition で観察して決まった結果。モデルの判断では覆せない。 */
  observed: boolean;
};

/**
 * モデルが scenario の判定を書いてよいか。probe の出力は builder が作った製品の出力なので、そこに仕込まれた文章で
 * judge を誘導できる。step definition で観察して決まった結果は覆させず、モデルが決めるのは決まっていない scenario だけにする。
 */
export function verdictRefusal(verdicts: Readonly<Record<string, Verdict>>, scenario: string, undecided: readonly string[] = []): string | undefined {
  if (verdicts[scenario]?.observed === true) return `${scenario} was decided by its step definitions and cannot be changed.`;
  // run_scenarios を流す前に判定を書かせない。モデルが決めてよいのは、step definition で決まらなかった scenario だけ。
  if (!undecided.includes(scenario)) return `${scenario} has not been left undecided by run_scenarios; run it first.`;
  return undefined;
}

/**
 * judge の役割。新しい sandbox に build の bundle を戻し、rig の launch で製品を起動してから、holdout の scenario を流す。
 * satisfaction は満たされた scenario の割合で、講評には scenario の文面を入れない。judge と rig と scenario は固定層に属し、
 * どのループも書き換えられない。
 */
export function judgeRole(deps: RoleDeps): RoleRuntime {
  return {
    role: "judge",
    async open(session, context: Context) {
      const holdout: ObjectStore | undefined = deps.holdout;
      if (holdout === undefined) throw new Error("judge needs the holdout store");
      const launched = new Set<string>();

      const load = async (api: ToolExecutionApi, ctx: Context) => {
        const request = (await api.snapshot(RequestDoc, api.conversationId, ctx))?.data ?? {};
        const prefix = judgePrefix(request.scenarioPrefix);
        const rig: RigManifest = await rigOf(deps.fixed, prefix, request.rig);
        return { prefix, rig, ...(await loadScenarios(holdout, prefix)) };
      };

      const ensureLaunched = async (env: ExecutionEnv, rig: RigManifest, ctx: Context) => {
        if (rig.launch === undefined || launched.has(env.id)) return;
        await launchProduct(env, rig, ctx);
        launched.add(env.id);
      };

      const writeVerdicts = async (
        api: ToolExecutionApi,
        loaded: { readonly prefix: string; readonly scenarios: readonly ScenarioText[]; readonly steps: readonly StepDefinition[] },
        update: (v: Record<string, Verdict>) => void,
        ctx: Context,
      ) => {
        const { scenarios } = loaded;
        const expected = [...loaded.steps.flatMap((s) => (s.expect?.contains === undefined ? [] : [s.expect.contains])), ...stepValues(scenarios, loaded.steps)];
        await api.commit(async (tx) => {
          const result = await tx.doc(ResultDoc, api.conversationId);
          // 判定は scenario の名前を鍵に持つので、依頼した側に返す ResultDoc には入れず、judge の会話の document に置く。
          const judged = await tx.doc(VerdictDoc, api.conversationId);
          const verdicts = { ...judged.verdicts };
          update(verdicts);
          judged.verdicts = verdicts;
          const total = scenarios.length;
          const satisfied = scenarios.filter((s) => verdicts[s.name]?.satisfied === true).length;
          const satisfaction = total === 0 ? 0 : satisfied / total;
          result.value = {
            total,
            satisfied,
            satisfaction,
            // 講評に入れるのは、step definition で観察した失敗の理由だけ。モデルが書いた理由は言い換えで scenario の文面を
            // 運べるので、決まった一文に替える。どちらも scenario の文面と値を取り除いてから渡す。
            critique: scrub(
              Object.values(verdicts)
                .filter((v) => !v.satisfied)
                .map((v) => `- ${v.observed === true ? critiqueReason(v.reason) : "the judge found observed behavior that does not satisfy the acceptance criteria; probe the product's behavior again"}`)
                .join("\n"),
              scenarios,
              expected,
            ),
          };
        }, ctx);
      };

      /**
       * 評価の Job では、採点にだけ使う scenario を、その置き場の step definition だけで流し、観察した合否をこの process だけが書ける
       * 置き場に残す。評価される側の QA が足した scenario と step definition は混ぜず、モデルの判断も入れない。評価される formica は
       * 同じデータベースに書けるので、採点はデータベースの記録ではなく、ここに残した観察から数える。
       */
      const recordScoring = async (env: ExecutionEnv, prefix: string, rig: RigManifest, incidents: readonly string[], ctx: Context) => {
        if (deps.verdicts === undefined) return;
        const task = parseTaskPrefix(prefix);
        const score = async (key: string) => {
          const scoring: Record<string, boolean> = {};
          if (task === undefined) return scoring;
          const { scenarios, steps } = await loadScenarios(holdout, scoringPrefix(task.repo, key));
          for (const outcome of await runDefinedSteps(env, rig, scenarios, steps, ctx)) scoring[outcome.scenario] = outcome.result === "passed";
          return scoring;
        };
        await deps.verdicts.put(`${session.sessionId}.json`, JSON.stringify({ prefix, scoring: await score(task?.key ?? ""), at: Date.now() }));
        // triage が一つにまとめた障害は、まとめた鍵のほかの障害の採点用の scenario も、同じ build で確かめる。確かめるのは
        // 採点用の scenario なので、まとめていない障害を名乗っても、直していなければ通らない。
        if (task === undefined) return;
        for (const incident of incidents) {
          if (incident === task.key || !/^[\w.:-]{1,200}$/.test(incident)) continue;
          await deps.verdicts.put(`${session.sessionId}.${createHash("sha256").update(incident).digest("hex").slice(0, 16)}.json`, JSON.stringify({ prefix: taskPrefix(task.repo, incident), scoring: await score(incident), at: Date.now() }));
        }
      };

      const readScenarios = defineTool({
        name: "read_scenarios",
        description: "Read the holdout scenarios for this build.",
        parameters: obj({}),
        replay: "safe",
        execute: async (_args, api, ctx) => {
          const { scenarios } = await load(api, ctx);
          return {
            output: [{ type: "text", text: scenarios.map((s) => `Scenario: ${s.name}\n${s.steps.map((t) => `  ${t}`).join("\n")}`).join("\n\n") || "No scenarios." }],
          };
        },
      });

      const runScenarios = defineTool({
        name: "run_scenarios",
        description: "Run every step that has a step definition against the launched product and record the scenarios whose steps are all defined.",
        parameters: obj({}),
        execute: async (_args, api, ctx) => {
          if (api.env === undefined) return { output: [{ type: "text", text: "No sandbox" }], isError: true };
          const loaded = await load(api, ctx);
          const { rig, scenarios, steps } = loaded;
          await ensureLaunched(api.env, rig, ctx);
          const outcomes = await runDefinedSteps(api.env, rig, scenarios, steps, ctx);
          const decided: Record<string, Verdict> = {};
          for (const outcome of outcomes) {
            if (outcome.result === "failed") decided[outcome.scenario] = { satisfied: false, reason: outcome.reason, observed: true };
            else if (outcome.result === "passed") decided[outcome.scenario] = { satisfied: true, reason: "every step was observed", observed: true };
          }
          await writeVerdicts(api, loaded, (v) => Object.assign(v, decided), ctx);
          await api.commit(async (tx) => {
            (await tx.doc(VerdictDoc, api.conversationId)).undecided = outcomes.filter((o) => o.result === "undecided").map((o) => o.scenario);
          }, ctx);
          const request = (await api.snapshot(RequestDoc, api.conversationId, ctx))?.data ?? {};
          const incidents = Array.isArray(request.incidents) ? request.incidents.filter((i): i is string => typeof i === "string") : [];
          await recordScoring(api.env, loaded.prefix, rig, incidents, ctx);
          const lines = outcomes.map((o) => `${o.scenario}: ${o.result === "failed" ? `failed (${o.reason})` : o.result === "undecided" ? "needs your judgement for undefined steps" : "passed"}`);
          return { output: [{ type: "text", text: lines.join("\n") || "No scenarios." }] };
        },
      });

      const probeTool = defineTool({
        name: "probe",
        description: "Observe the launched product with one of the rig's probes.",
        parameters: obj({ name: str(), args: opt(arr(str())) }),
        execute: async (args, api, ctx) => {
          if (api.env === undefined) return { output: [{ type: "text", text: "No sandbox" }], isError: true };
          const { rig } = await load(api, ctx);
          const probe = rig.probes.find((p) => p.name === args.name);
          if (probe === undefined) return { output: [{ type: "text", text: `No probe ${args.name}; probes: ${rig.probes.map((p) => p.name).join(", ")}` }], isError: true };
          await ensureLaunched(api.env, rig, ctx);
          const observed = await runProbe(api.env, probe, args.args ?? [], ctx);
          return { output: [{ type: "text", text: `exit ${observed.exitCode}${observed.status === undefined ? "" : ` status ${observed.status}`}\n${tail(observed.output, 3000)}` }] };
        },
      });

      const recordVerdict = defineTool({
        name: "record_verdict",
        description: "Record whether one scenario that run_scenarios left undecided is satisfied, with a reason about observed behavior that does not quote the scenario.",
        parameters: obj({ scenario: str(), satisfied: bool(), reason: str({ minLength: 1 }) }),
        execute: async (args, api, ctx) => {
          const loaded = await load(api, ctx);
          const { scenarios } = loaded;
          if (!scenarios.some((s) => s.name === args.scenario)) return { output: [{ type: "text", text: `No scenario named ${args.scenario}` }], isError: true };
          let refusal: string | undefined;
          const undecided = (await api.snapshot(VerdictDoc, api.conversationId, ctx))?.undecided ?? [];
          await writeVerdicts(api, loaded, (v) => {
            refusal = verdictRefusal(v, args.scenario, undecided);
            if (refusal === undefined) v[args.scenario] = { satisfied: args.satisfied, reason: args.reason, observed: false };
          }, ctx);
          if (refusal !== undefined) return { output: [{ type: "text", text: refusal }], isError: true };
          return { output: [{ type: "text", text: "Recorded." }] };
        },
      });

      const opened = await openRole(
        session,
        deps,
        {
          role: "judge",
          loop: "inner",
          defaultMode: "heavy",
          extensions: [defineExtension({ name: "formica.judge", tools: [readScenarios, runScenarios, probeTool, recordVerdict] })],
          maxTurns: 80,
        },
        context,
      );
      return asSession(opened, {
        abort: async (_reason, ctx) => {
          await opened.root.abort(ctx, { background: true });
          await deps.router.release(session.sessionId);
        },
        close: async () => {
          // judge の sandbox は一回の採点のためのものなので、session を手放すときに消す。
          await deps.router.release(session.sessionId);
        },
      });
    },
  };
}
