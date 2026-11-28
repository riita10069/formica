import { defineExtension, hook, ToolTask, type Extension, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { globPattern, textOf, type ObjectStore } from "@formica/core";

/**
 * 固定層の書き込みの決まり。Oh My Pi の TTSR (stream rules) に倣い、モデルが書こうとした中身が条件に合えば、その場で決まりを
 * 示す。interrupt の決まりは書き込みを止めて理由を返し、そうでない決まりは書いたあとの結果に注意を足す。
 *
 * 決まりは人間だけが書く固定層の rules/ からだけ読む。製品のリポジトリの文章は信頼しない人も書けるので、決まりにしない。
 * 閉じた PR のレビューで繰り返し指摘されたことを、prompt を書き直さずに一つの決まりにできる。
 */
export interface Rule {
  readonly name: string;
  readonly description: string;
  /** 書く中身に当てる正規表現。どれか一つに合えば当たる。 */
  readonly conditions: readonly RegExp[];
  /** 書く先のパスの glob。書かなければどのファイルにも当てる。 */
  readonly scope?: RegExp;
  /** 合えば書き込みを止める。書かなければ止めずに注意を足す。 */
  readonly interrupt: boolean;
  /** once なら一つの会話で一度だけ示す。always なら合うたびに示す。 */
  readonly repeat: "once" | "always";
  readonly body: string;
}

const MAX_PATTERN = 200;
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** front matter の一行ずつの key: value を読む。値は引用符を外す。list は [a, b] か、続く - の行で書く。 */
function frontMatter(text: string): { fields: Record<string, string | string[]>; body: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (match === null) return undefined;
  const fields: Record<string, string | string[]> = {};
  let listKey: string | undefined;
  for (const line of match[1]!.split(/\r?\n/)) {
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item !== null && listKey !== undefined) {
      (fields[listKey] as string[]).push(unquote(item[1]!));
      continue;
    }
    const pair = /^([a-zA-Z]+):\s*(.*)$/.exec(line);
    if (pair === null) continue;
    const [, key, raw] = pair as unknown as [string, string, string];
    if (raw === "") {
      fields[key] = [];
      listKey = key;
    } else {
      fields[key] = unquote(raw);
      listKey = undefined;
    }
  }
  return { fields, body: text.slice(match[0].length).trim() };
}

const unquote = (value: string) => value.trim().replace(/^(['"])(.*)\1$/, "$2");

/** 決まりの markdown を読む。形が崩れていれば、どこが悪いかを投げる。固定層を確かめる CI と、harness の両方が使う。 */
export function parseRule(fileName: string, text: string): Rule {
  const parsed = frontMatter(text);
  if (parsed === undefined) throw new Error(`rule ${fileName} needs a front matter`);
  const { fields, body } = parsed;
  const name = typeof fields.name === "string" ? fields.name : fileName.replace(/\.md$/, "");
  if (!NAME.test(name)) throw new Error(`rule ${fileName} needs a lower-case name`);
  const raw = fields.condition;
  const patterns = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  if (patterns.length === 0) throw new Error(`rule ${name} needs a condition`);
  const conditions = patterns.map((pattern) => {
    if (pattern.length > MAX_PATTERN) throw new Error(`rule ${name} has a condition longer than ${MAX_PATTERN} characters`);
    try {
      return new RegExp(pattern, "m");
    } catch (error) {
      throw new Error(`rule ${name} has a condition that is not a regular expression: ${(error as Error).message}`, { cause: error });
    }
  });
  const repeat = fields.repeat ?? "once";
  if (repeat !== "once" && repeat !== "always") throw new Error(`rule ${name} has an unknown repeat ${String(repeat)}`);
  const interrupt = fields.interrupt ?? "false";
  if (interrupt !== "true" && interrupt !== "false") throw new Error(`rule ${name} needs interrupt to be true or false`);
  if (body === "") throw new Error(`rule ${name} says nothing`);
  return {
    name,
    description: typeof fields.description === "string" ? fields.description : "",
    conditions,
    ...(typeof fields.scope === "string" ? { scope: globPattern(fields.scope) } : {}),
    interrupt: interrupt === "true",
    repeat,
    body,
  };
}

/** 固定層の rules/ の決まりをすべて読む。読めない決まりがあれば投げ、壊れた決まりを黙って外さない。 */
export async function loadRules(fixed: ObjectStore | undefined): Promise<Rule[]> {
  if (fixed === undefined) return [];
  const keys = (await fixed.list("rules/")).filter((key) => key.endsWith(".md")).sort();
  const rules: Rule[] = [];
  for (const key of keys) rules.push(parseRule(key.slice("rules/".length), textOf(await fixed.get(key)) ?? ""));
  return rules;
}

/** 書き込みの道具が書こうとしているパスと中身。edit は書き換える行の中身だけを、write はファイルの中身を見る。 */
export function writtenBy(name: string, args: Record<string, unknown>): { path: string; text: string } | undefined {
  const path = typeof args.path === "string" ? args.path : undefined;
  if (path === undefined) return undefined;
  if (name === "write" && typeof args.content === "string") return { path, text: args.content };
  if (name === "edit" && Array.isArray(args.edits)) {
    const text = args.edits.map((edit) => (typeof (edit as { content?: unknown }).content === "string" ? (edit as { content: string }).content : "")).join("\n");
    return { path, text };
  }
  return undefined;
}

/** 書こうとしている中身に当たる決まり。 */
export function matchingRules(rules: readonly Rule[], path: string, text: string): Rule[] {
  const relative = path.replace(/^\.?\//, "");
  return rules.filter((rule) => (rule.scope === undefined || rule.scope.test(relative)) && rule.conditions.some((condition) => condition.test(text)));
}

const show = (rule: Rule) => `[formica rule ${rule.name}] ${rule.body}`;

/**
 * 書き込みの決まりの extension。interrupt の決まりは、書く前に止めて理由を返す。止めた書き込みは何も書かないので、モデルは
 * 決まりに合う形で書き直す。そうでない決まりは、書いたあとの結果に注意を足す。once の決まりは一つの会話で一度だけ示す。
 * Pod が入れ替わって会話を開き直すと、once の決まりはもう一度示されるが、決まりを守らせる側に倒れるので困らない。
 */
export function createRulesExtension(rules: () => readonly Rule[]): Extension {
  const shown = new Set<string>();
  const due = (rule: Rule) => rule.repeat === "always" || !shown.has(rule.name);
  return defineExtension({
    name: "formica.rules",
    hooks: [
      hook(ToolTask, {
        beforeTool: (call) => {
          const written = writtenBy(call.name, call.arguments);
          if (written === undefined) return undefined;
          const stops = matchingRules(rules(), written.path, written.text).filter((rule) => rule.interrupt);
          if (stops.length === 0) return undefined;
          // 止める決まりは、守られるまで毎回止める。
          return { block: `Not written: ${written.path} breaks the fixed layer's rules.\n${stops.map(show).join("\n")}` };
        },
        afterTool: (call, result) => {
          if (result.isError === true) return undefined;
          const written = writtenBy(call.name, call.arguments);
          if (written === undefined) return undefined;
          const notes = matchingRules(rules(), written.path, written.text).filter((rule) => !rule.interrupt && due(rule));
          if (notes.length === 0) return undefined;
          for (const rule of notes) shown.add(rule.name);
          return { ...result, output: [...(result.output ?? []), { type: "text", text: notes.map(show).join("\n") }] } satisfies ToolExecutionResult;
        },
      }),
    ],
  });
}
