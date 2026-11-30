import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { textOf, type ObjectStore } from "@formica/core";

const run = promisify(execFile);

/**
 * 固定層の lint/ の Rego で、PM の spec、planner の plan、judge の tenets の指摘を確かめる。決まりは人間だけが書く固定層にあり、
 * どの役割も書き換えられない。lint/ が無ければ何も評価しない。決まりが評価できなければ、黙って通さずに誤りを投げる。
 */

/** Rego の決まりが返す一件。spec では Markdown の行、plan では項目の番号を line に入れる。 */
export type LintFinding = {
  rule: string;
  line: number;
  msg: string;
};

export type LintResult = {
  deny: LintFinding[];
  warn: LintFinding[];
};

export type LintPackage = "spec" | "plan" | "review";

/** Markdown の塊。行は 1 から数え、塊の最初の行を指す。 */
export type MarkdownBlock =
  | { readonly type: "heading"; readonly level: number; readonly text: string; readonly line: number }
  | { readonly type: "paragraph"; readonly text: string; readonly line: number }
  | { readonly type: "item"; readonly text: string; readonly ordered: boolean; readonly line: number }
  | { readonly type: "code"; readonly text: string; readonly line: number }
  | { readonly type: "comment"; readonly text: string; readonly line: number };

/**
 * spec の Markdown を見出し、段落、箇条書きの項目に分ける。決まりが指す行を、Issue に載るコメントの行とそろえるため、
 * 本文そのものから数える。fence の中は一つの code の塊にし、見出しや項目としては読まない。
 */
export function parseMarkdown(text: string): MarkdownBlock[] {
  const lines = text.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let open: { type: "paragraph" | "item"; text: string; line: number; ordered: boolean } | undefined;
  const close = () => {
    if (open === undefined) return;
    blocks.push(open.type === "item" ? { type: "item", text: open.text, ordered: open.ordered, line: open.line } : { type: "paragraph", text: open.text, line: open.line });
    open = undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const line = i + 1;
    const fence = /^\s*(`{3,}|~{3,})/.exec(raw);
    if (fence !== null) {
      close();
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length && !lines[j]!.trimStart().startsWith(fence[1]!)) body.push(lines[j++]!);
      blocks.push({ type: "code", text: body.join("\n"), line });
      i = j;
      continue;
    }
    if (raw.trim() === "") {
      close();
      continue;
    }
    if (/^\s*<!--/.test(raw)) {
      close();
      blocks.push({ type: "comment", text: raw.trim(), line });
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(raw);
    if (heading !== null) {
      close();
      blocks.push({ type: "heading", level: heading[1]!.length, text: heading[2]!, line });
      continue;
    }
    const item = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(raw);
    if (item !== null) {
      close();
      open = { type: "item", text: item[2]!.trim(), line, ordered: /\d/.test(item[1]!) };
      continue;
    }
    // 項目の続きの行と、段落の続きの行は、前の塊に足す。
    if (open !== undefined) open.text = `${open.text} ${raw.trim()}`;
    else open = { type: "paragraph", text: raw.trim(), line, ordered: false };
  }
  close();
  return blocks;
}

/** spec の本文が名指す Issue の番号。Depends on の行と、文の中の #N を拾う。 */
export function referencedIssues(text: string): number[] {
  return [...new Set([...text.matchAll(/(?<![\w&/])#([1-9][0-9]{0,8})\b/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
}

/** 決まりが返した一覧を、役割に返す行にする。 */
export function formatFindings(findings: readonly LintFinding[]): string {
  return findings.map((f) => `${f.line}: [${f.rule}] ${f.msg}`).join("\n");
}

/** 固定層の lint/ の Rego。試験の _test.rego は読まない。決まりの部品を別のファイルに分けてもよい。 */
export async function lintPolicies(fixed: ObjectStore | undefined): Promise<Record<string, string>> {
  if (fixed === undefined) return {};
  const keys = await fixed.list("lint/");
  const out: Record<string, string> = {};
  for (const key of keys) {
    const name = key.slice("lint/".length);
    if (!/^[\w.-]+\.rego$/.test(name) || name.endsWith("_test.rego")) continue;
    const text = textOf(await fixed.get(key));
    if (text !== undefined) out[name] = text;
  }
  return out;
}

const findings = (pkg: LintPackage, kind: "deny" | "warn", value: unknown): LintFinding[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`lint/${pkg}.rego: ${kind} must be a set of {"rule", "line", "msg"}`);
  return value.map((f: unknown) => {
    const { rule, line, msg } = (f ?? {}) as Record<string, unknown>;
    if (typeof rule !== "string" || typeof msg !== "string" || typeof line !== "number" || !Number.isInteger(line)) throw new Error(`lint/${pkg}.rego: every ${kind} needs a string rule, an integer line and a string msg, not ${JSON.stringify(f)}`);
    return { rule, line, msg };
  });
};

/**
 * 固定層の lint/<pkg>.rego で input を評価する。そのファイルが無ければ undefined を返し、何も確かめない。opa が動かない、決まりが
 * 壊れている、決まりが形の違う値を返すときは投げる。黙って通すと、人間が置いた決まりが効いていないことに誰も気づかない。
 */
export async function evaluateLint(fixed: ObjectStore | undefined, pkg: LintPackage, input: unknown, options: { readonly opaPath?: string } = {}): Promise<LintResult | undefined> {
  const policies = await lintPolicies(fixed);
  if (policies[`${pkg}.rego`] === undefined) return undefined;
  return evaluatePolicies(policies, pkg, input, options);
}

export async function evaluatePolicies(policies: Readonly<Record<string, string>>, pkg: LintPackage, input: unknown, options: { readonly opaPath?: string } = {}): Promise<LintResult> {
  const dir = await mkdtemp(join(tmpdir(), "formica-lint-"));
  try {
    const data = join(dir, "policies");
    await mkdir(data);
    for (const [name, text] of Object.entries(policies)) {
      if (!/^[\w.-]+\.rego$/.test(name)) throw new Error(`Invalid policy name ${name}`);
      await writeFile(join(data, name), text);
    }
    await writeFile(join(dir, "input.json"), JSON.stringify(input));
    let stdout: string;
    try {
      ({ stdout } = await run(options.opaPath ?? "opa", ["eval", "--format", "json", "--strict-builtin-errors", "--data", data, "--input", join(dir, "input.json"), `data.formica.lint.${pkg}`], { maxBuffer: 16 * 1024 * 1024 }));
    } catch (error) {
      const e = error as { stderr?: string; stdout?: string; message: string };
      throw new Error(`lint/${pkg}.rego could not be evaluated: ${(e.stdout || e.stderr || e.message).trim().slice(0, 2000)}`, { cause: error });
    }
    const value = (JSON.parse(stdout) as { result?: { expressions: { value: unknown }[] }[] }).result?.[0]?.expressions[0]?.value;
    if (value === undefined || typeof value !== "object" || value === null) throw new Error(`lint/${pkg}.rego defines no package formica.lint.${pkg}`);
    const v = value as { deny?: unknown; warn?: unknown };
    const byLine = (a: LintFinding, b: LintFinding) => a.line - b.line || a.rule.localeCompare(b.rule) || a.msg.localeCompare(b.msg);
    return { deny: findings(pkg, "deny", v.deny).sort(byLine), warn: findings(pkg, "warn", v.warn).sort(byLine) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
