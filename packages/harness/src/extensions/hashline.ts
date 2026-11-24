import { createHash } from "node:crypto";

/**
 * hashline。行ごとに内容のハッシュを付けて見せ、edit はそのハッシュを目印に書き換える。
 * 目印の行が読んだときから変わっていれば edit を拒むので、古い内容を前提にした書き換えで別の行を壊さない。
 * Oh My Pi (MIT) の hashline の考え方を、formica の read と edit の形に作り直した。
 */
export const lineHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 4);

export const formatLine = (number: number, text: string): string => `${number}:${lineHash(text)}|${text}`;

export interface Anchor {
  readonly line: number;
  readonly hash: string;
}

export function parseAnchor(anchor: string): Anchor {
  const match = /^(\d+):([0-9a-f]{4})$/.exec(anchor.trim());
  if (match === null) throw new Error(`Invalid anchor "${anchor}"; use LINE:HASH as shown by read`);
  return { line: Number(match[1]), hash: match[2]! };
}

export interface LineEdit {
  /** 置き換える最初の行。 */
  readonly anchor: string;
  /** 置き換える最後の行。省けば anchor の一行だけ。 */
  readonly end?: string;
  /** anchor の行の後ろに足すときは true。行は置き換えない。 */
  readonly insertAfter?: boolean;
  readonly content: string;
}

export class StaleAnchor extends Error {
  readonly anchor: string;
  readonly current: string;

  constructor(anchor: string, current: string) {
    super(`Line ${anchor} changed since it was read; current: ${current}`);
    this.name = "StaleAnchor";
    this.anchor = anchor;
    this.current = current;
  }
}

/** 目印をすべて確かめてから、下の行から順に書き換える。重なる編集は拒む。 */
export function applyEdits(text: string, edits: readonly LineEdit[]): { text: string; touched: { from: number; to: number }[] } {
  const endsWithNewline = text.endsWith("\n");
  const lines = text.split("\n");
  if (endsWithNewline) lines.pop();
  const check = (raw: string): number => {
    const anchor = parseAnchor(raw);
    const current = lines[anchor.line - 1];
    if (current === undefined) throw new StaleAnchor(raw, "(no such line)");
    if (lineHash(current) !== anchor.hash) throw new StaleAnchor(raw, formatLine(anchor.line, current));
    return anchor.line;
  };
  const ranges = edits.map((edit) => {
    const from = check(edit.anchor);
    const to = edit.end === undefined ? from : check(edit.end);
    if (to < from) throw new Error(`Edit end ${edit.end} is before its anchor ${edit.anchor}`);
    return { edit, from, to };
  });
  const sorted = [...ranges].sort((a, b) => b.from - a.from);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.to >= sorted[i - 1]!.from) throw new Error("Edits overlap; merge them into one edit");
  }
  const touched: { from: number; to: number }[] = [];
  for (const { edit, from, to } of sorted) {
    const replacement = edit.content === "" ? [] : edit.content.replace(/\n$/, "").split("\n");
    if (edit.insertAfter === true) {
      lines.splice(from, 0, ...replacement);
      touched.push({ from: from + 1, to: from + replacement.length });
    } else {
      lines.splice(from - 1, to - from + 1, ...replacement);
      touched.push({ from, to: from + replacement.length - 1 });
    }
  }
  return { text: lines.join("\n") + (endsWithNewline ? "\n" : ""), touched: touched.reverse() };
}

const DECLARATION =
  /^\s*(export\s|function\s|async function\s|class\s|interface\s|type\s|enum\s|def\s|func\s|package\s|module\s|impl\s|struct\s|trait\s|pub\s|public\s|private\s|protected\s|#{1,3}\s)/;

/**
 * 長いファイルは全文ではなく要約して返す。宣言らしい行だけを hashline で並べ、続きは offset と limit で読ませる。
 * コンパイルエラーの出力と同じく、大きな出力で context を埋めないため。
 */
export function outline(text: string, maxLines: number): string {
  const lines = text.split("\n");
  const shown = lines
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ line }) => DECLARATION.test(line))
    .slice(0, maxLines)
    .map(({ line, number }) => formatLine(number, line));
  return [
    `(${lines.length} lines; showing an outline of declarations. Read ranges with offset and limit.)`,
    ...shown,
  ].join("\n");
}
