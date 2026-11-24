import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { createBashTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { applyEdits, formatLine, outline, StaleAnchor } from "./hashline.ts";

const LONG_FILE_LINES = 400;
const MAX_OUTPUT_LINES = 200;

const text = (value: string) => [{ type: "text" as const, text: value }];

const quote = (arg: string) => `'${arg.replace(/'/g, `'\\''`)}'`;

function requireEnv<T>(env: T | undefined): T {
  if (env === undefined) throw new Error("No sandbox is available for this conversation");
  return env;
}

export const readTool = defineTool({
  name: "read",
  description:
    "Read a text file. Every line is shown as LINE:HASH|text; pass LINE:HASH anchors to edit. Long files return an outline; read ranges with offset (1-based) and limit.",
  parameters: obj({ path: str(), offset: opt(int({ minimum: 1 })), limit: opt(int({ minimum: 1 })) }),
  replay: "safe",
  execute: async (args, api, context) => {
    const env = requireEnv(api.env);
    const result = await env.readTextFile(args.path, context);
    if (!result.ok) return { output: text(result.error.message), isError: true };
    const content = result.value;
    if (content.includes("\u0000")) return { output: text(`${args.path} looks binary`), isError: true };
    const lines = content.split("\n");
    if (content.endsWith("\n")) lines.pop();
    if (args.offset === undefined && args.limit === undefined && lines.length > LONG_FILE_LINES) {
      return { output: text(outline(content, MAX_OUTPUT_LINES)) };
    }
    const start = (args.offset ?? 1) - 1;
    const end = Math.min(lines.length, start + (args.limit ?? LONG_FILE_LINES));
    const shown = lines.slice(start, end).map((line, index) => formatLine(start + index + 1, line));
    const rest = end < lines.length ? [`(${lines.length - end} more lines; continue with offset ${end + 1})`] : [];
    return { output: text([...shown, ...rest].join("\n")) };
  },
});

export const editTool = defineTool({
  name: "edit",
  description:
    "Replace lines of a file by their LINE:HASH anchors from read. Each edit replaces anchor..end (inclusive) with content, or inserts content after anchor when insertAfter is true. Edits are refused if any anchored line changed since it was read.",
  parameters: obj({
    path: str(),
    edits: arr(obj({ anchor: str(), end: opt(str()), insertAfter: opt(bool()), content: str() }), { minItems: 1 }),
  }),
  execute: async (args, api, context) => {
    const env = requireEnv(api.env);
    const current = await env.readTextFile(args.path, context);
    if (!current.ok) return { output: text(current.error.message), isError: true };
    let applied: ReturnType<typeof applyEdits>;
    try {
      applied = applyEdits(current.value, args.edits);
    } catch (error) {
      const hint = error instanceof StaleAnchor ? " Read the file again for fresh anchors." : "";
      return { output: text(`${(error as Error).message}.${hint}`), isError: true };
    }
    const written = await env.writeFile(args.path, applied.text, context);
    if (!written.ok) return { output: text(written.error.message), isError: true };
    const lines = applied.text.split("\n");
    const windows = applied.touched.map(({ from, to }) => {
      const start = Math.max(1, from - 2);
      const stop = Math.min(lines.length, Math.max(from, to) + 2);
      return lines
        .slice(start - 1, stop)
        .map((line, index) => formatLine(start + index, line))
        .join("\n");
    });
    return { output: text(`Edited ${args.path}.\n${windows.join("\n...\n")}`) };
  },
});

export const grepTool = defineTool({
  name: "grep",
  description: "Search file contents with an extended regular expression. Returns path:line:text matches.",
  parameters: obj({ pattern: str(), path: opt(str()), glob: opt(str()) }),
  replay: "safe",
  execute: async (args, api, context) => {
    const env = requireEnv(api.env);
    const include = args.glob === undefined ? "" : ` --include=${quote(args.glob)}`;
    const command = `grep -rnE --exclude-dir=.git --exclude-dir=node_modules${include} -- ${quote(args.pattern)} ${quote(args.path ?? ".")}`;
    return runListing(env, command, context, "no matches");
  },
});

/** - で始まる path を、コマンドの式や option と取り違えられないよう ./ を前に付ける。 */
const asPath = (path: string): string => (path.startsWith("-") ? `./${path}` : path);

export const findTool = defineTool({
  name: "find",
  description: "Find files whose name matches a glob pattern.",
  parameters: obj({ pattern: str(), path: opt(str()) }),
  replay: "safe",
  execute: async (args, api, context) => {
    const env = requireEnv(api.env);
    // find は最初の引数が - で始まると式として読み、-delete なら消す。読むだけの道具なので、path は必ず path として渡す。
    const command = `find ${quote(asPath(args.path ?? "."))} -name ${quote(args.pattern)} -not -path '*/.git/*' -not -path '*/node_modules/*'`;
    return runListing(env, command, context, "no files");
  },
});

async function runListing(
  env: NonNullable<Parameters<Parameters<typeof defineTool>[0]["execute"]>[1]["env"]>,
  command: string,
  context: Parameters<Parameters<typeof defineTool>[0]["execute"]>[2],
  empty: string,
) {
  let output = "";
  const result = await env.exec(command, { onOutput: (chunk) => (output += chunk) }, context);
  if (!result.ok) return { output: text(result.error.message), isError: true };
  const lines = output.split("\n").filter((line) => line !== "");
  if (result.value.exitCode > 1) return { output: text(output || `exit ${result.value.exitCode}`), isError: true };
  if (lines.length === 0) return { output: text(empty) };
  const shown = lines.slice(0, MAX_OUTPUT_LINES);
  const more = lines.length > shown.length ? [`(${lines.length - shown.length} more; narrow the search)`] : [];
  return { output: text([...shown, ...more].join("\n")) };
}

/**
 * coding の extension。read、edit、write、grep、find と bash を出す。どれも呼び出しの env を通してだけ
 * ファイルとプロセスに触るので、軽い sandbox と重い sandbox のどちらで動いても同じに見える。
 * bash は Pi Durable のものを使い、出力の末尾だけを残して context を埋めないようにする。
 */
export const CodingExtension = defineExtension({
  name: "formica.coding",
  tools: [readTool, editTool, createWriteTool(), grepTool, findTool, createBashTool()],
});
