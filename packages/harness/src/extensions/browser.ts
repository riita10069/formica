import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, ToolResultEntry, type TaskRuntime, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { browserDir } from "@formica/sandbox";
import { BROWSER_ACTIONS, matchesGlob, parseRigManifest, type BrowserStep, type Charter, type RigManifest } from "@formica/core";
import { browse, browserTarget, describeReply, readScreenshot } from "../browser-run.ts";
import { RequestDoc, SubagentDoc } from "../docs.ts";
import { startProduct } from "../rig-run.ts";
import { treeFingerprint } from "./review.ts";

/** 一つの答えに付ける画像の上限。スクショは大きいので、一枚ずつ見せる。 */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

export interface BrowserOptions {
  /** この会話の rig。無ければ依頼の document から読む。judge は固定層から読み直した rig を渡す。 */
  readonly rig?: (api: ToolExecutionApi, context: Context) => Promise<RigManifest | undefined>;
  /** charter の記録を document にも残す。judge は判定の材料にする。 */
  readonly onRecord?: (api: ToolExecutionApi, record: ExplorationRecord, context: Context) => Promise<void>;
  /** ブラウザの動きを動画に録る。builder だけが録り、PR の証拠に残す。judge の画面は holdout の値を写すので録らない。 */
  readonly video?: boolean;
}

export interface ExplorationRecord {
  readonly charter: string;
  readonly verdict: "passed" | "failed";
  readonly observed: string;
  readonly screenshots: readonly string[];
}

/** subagent の子の会話なら、その親の会話。子の会話は依頼の document を持たないので、rig は親から読む。 */
async function parentOf(api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, context: Context): Promise<number | undefined> {
  const parent = (await api.snapshot(SubagentDoc, api.conversationId, context))?.parent ?? 0;
  return parent === 0 ? undefined : parent;
}

export const rigFromRequest = async (api: ToolExecutionApi, context: Context): Promise<RigManifest | undefined> => {
  let data = (await api.snapshot(RequestDoc, api.conversationId, context))?.data ?? {};
  const parent = data.rig === undefined ? await parentOf(api, context) : undefined;
  if (parent !== undefined) data = (await api.snapshot(RequestDoc, parent as never, context))?.data ?? {};
  return data.rig === undefined ? undefined : parseRigManifest(data.rig);
};

/** ブラウザの置き場を分ける名前。subagent の子の会話は、それぞれ自分のブラウザで歩く。根の会話は今までの置き場を使う。 */
async function browserScope(api: Pick<ToolExecutionApi, "snapshot" | "conversationId">, context: Context): Promise<string | undefined> {
  return (await parentOf(api, context)) === undefined ? undefined : `c${String(api.conversationId)}`;
}

/** charter を、モデルが歩き回れる指示の文にする。手順書の file があれば、その中身も付ける。 */
export function describeCharter(charter: Charter, rig: Pick<RigManifest, "assets">): string {
  const lines = [`Charter ${charter.name}: ${charter.goal}`];
  if (charter.when !== undefined) lines.push(`Applies only when \`${charter.when}\` succeeds in the sandbox's working tree; verify and run_final_checks say which charters apply.`);
  if (charter.start !== undefined) lines.push(`Start at: ${charter.start}`);
  if (charter.steps !== undefined && charter.steps.length > 0) lines.push("Steps:", ...charter.steps.map((s, i) => `  ${i + 1}. ${s}`));
  if (charter.lookFor !== undefined && charter.lookFor.length > 0) lines.push("Fail it if you see:", ...charter.lookFor.map((l) => `  - ${l}`));
  const file = charter.file === undefined ? undefined : rig.assets?.[charter.file];
  if (file !== undefined) lines.push(`Test plan (${charter.file}):`, file.slice(0, 6000));
  lines.push(`Take at least ${charter.screenshots ?? 1} screenshot(s) of what you checked, then call record_exploration.`);
  return lines.join("\n");
}

/**
 * 最後に作業ツリーを書き換えたあとに、通ったと記録された charter。Ralph と judge が、記録の足りない charter を見つけるのに使う。
 * now に今の作業ツリーの id を渡すと、記録したときの作業ツリーが今と違う記録を数えない。edit と write の道具の名前だけでは、bash で
 * 書き換えたあとも前の記録が通ったままになる。
 */
type EntryReader = Pick<TaskRuntime<unknown, unknown, unknown, object>, "entries">;

export async function exploredSinceEdit(api: EntryReader, context: Context, now?: string): Promise<Map<string, { verdict: string; observed: string; screenshots: readonly string[] }>> {
  const found = new Map<string, { verdict: string; observed: string; screenshots: readonly string[] }>();
  const { items } = await api.entries({ order: "descending" }, 1000, undefined, context);
  for (const entry of items) {
    if (entry.kind === "pi.reset") break;
    if (!ToolResultEntry.is(entry)) continue;
    const result = entry.model?.[0] as { toolName?: string; isError?: boolean; details?: { charter?: string; verdict?: string; observed?: string; screenshots?: string[]; tree?: string } } | undefined;
    if (result?.toolName === "edit" || result?.toolName === "write") break;
    if (result?.isError === true) continue;
    // subagent の子が record_exploration で残した記録は、subagent の道具の結果の details に載る。子の答えの文は数えない。
    const records =
      result?.toolName === "record_exploration" ? [result.details]
      : result?.toolName === "subagent" || result?.toolName === "walk_charters" ? ((result.details as { explorations?: unknown } | undefined)?.explorations as typeof result.details[] | undefined) ?? []
      : [];
    for (const d of Array.isArray(records) ? records : []) {
      if (now !== undefined && d?.tree !== undefined && d.tree !== now) continue;
      if (typeof d?.charter === "string" && typeof d.verdict === "string" && !found.has(d.charter)) found.set(d.charter, { verdict: d.verdict, observed: d.observed ?? "", screenshots: d.screenshots ?? [] });
    }
  }
  return found;
}

/** charter ごとの、最後の記録が通ったときの作業ツリー。最後の記録が落ちていれば入れない。会話の reset より前は見ない。 */
async function lastPassedTrees(api: EntryReader, context: Context): Promise<Map<string, string>> {
  const last = new Map<string, string | undefined>();
  const { items } = await api.entries({ order: "descending" }, 1000, undefined, context);
  for (const entry of items) {
    if (entry.kind === "pi.reset") break;
    if (!ToolResultEntry.is(entry)) continue;
    const result = entry.model?.[0] as { toolName?: string; isError?: boolean; details?: { charter?: string; verdict?: string; tree?: string; explorations?: unknown } } | undefined;
    if (result?.isError === true) continue;
    const records =
      result?.toolName === "record_exploration" ? [result.details]
      : result?.toolName === "subagent" || result?.toolName === "walk_charters" ? ((result.details?.explorations as (typeof result.details)[] | undefined) ?? [])
      : [];
    for (const d of Array.isArray(records) ? records : []) {
      if (typeof d?.charter !== "string" || last.has(d.charter)) continue;
      last.set(d.charter, d.verdict === "passed" ? d.tree : undefined);
    }
  }
  return new Map([...last].filter((e): e is [string, string] => e[1] !== undefined));
}

/**
 * まだ通ったと記録されていない charter。touchedSince を渡すと、前の作業ツリーで通った charter は、そのあとに変えたファイルが
 * charter の touches に一つも当たらなければ通ったままとみなす。サーバのファイルを一つ直すたびに画面の charter まで歩き直すと、
 * slidev-spot の #6 では一時間に walk_charters を七回呼んだ。
 */
export async function chartersLeft(
  api: EntryReader,
  rig: Pick<RigManifest, "explore">,
  context: Context,
  now?: string,
  touchedSince?: (tree: string) => Promise<readonly string[] | undefined>,
): Promise<Charter[]> {
  if ((rig.explore ?? []).length === 0) return [];
  const explored = await exploredSinceEdit(api, context, now);
  const left = (rig.explore ?? []).filter((c) => explored.get(c.name)?.verdict !== "passed");
  if (touchedSince === undefined || now === undefined || left.length === 0) return left;
  const passed = await lastPassedTrees(api, context);
  const still: Charter[] = [];
  for (const charter of left) {
    const tree = passed.get(charter.name);
    if (tree === undefined || charter.touches === undefined || charter.touches.length === 0) {
      still.push(charter);
      continue;
    }
    const changed = await touchedSince(tree);
    if (changed === undefined || changed.some((file) => charter.touches!.some((glob) => matchesGlob(file, glob)))) still.push(charter);
  }
  return still;
}

/**
 * sandbox の中のブラウザの extension。builder と judge は、起動した製品を利用者と同じようにブラウザで歩き回り、要素を押し、
 * 入力し、スクショを撮って画面を自分の目で確かめる。rig の explore の charter は、歩き回った結果を record_exploration で残す。
 */
export function createBrowserExtension(options: BrowserOptions = {}) {
  const rigOf = options.rig ?? rigFromRequest;

  const browser = defineTool({
    name: "browser",
    description: [
      "Drive a real Chromium inside your sandbox against the product you launched there, as a user would.",
      "open a path (\"/\" or \"/cart\") on the product, then act on elements by the ref numbers the answer lists: click, fill (value), press (key), select (value), check, hover.",
      "You can also pick an element by label (fill) or by its visible text (click), or by a CSS selector.",
      "wait for a text, take a screenshot (name it; you will see the image), read the console errors and failed requests, go back or reload.",
      "Pass relaunch: true with open after you change code, so the product restarts on your current code.",
      "Pass locale (\"en-US\", \"ja-JP\") or colorScheme (\"light\", \"dark\") with open to see the product in another language or colour scheme; it starts from en-US (or the rig's FORMICA_BROWSER_LOCALE) and light.",
      "Look at every screenshot you take: check the layout, the text, and that nothing is broken, not only that the page loaded.",
    ].join(" "),
    parameters: obj({
      action: oneOf(BROWSER_ACTIONS),
      url: opt(str({ maxLength: 2000 })),
      ref: opt(int({ minimum: 1 })),
      selector: opt(str({ maxLength: 500 })),
      text: opt(str({ maxLength: 500 })),
      label: opt(str({ maxLength: 200 })),
      value: opt(str({ maxLength: 5000 })),
      key: opt(str({ maxLength: 50 })),
      name: opt(str({ pattern: "^[A-Za-z0-9_-]{1,64}$" })),
      fullPage: opt(bool()),
      ms: opt(int({ minimum: 0, maximum: 10_000 })),
      relaunch: opt(bool()),
      locale: opt(str({ pattern: "^[a-z]{2,3}(-[A-Z]{2})?$" })),
      colorScheme: opt(oneOf(["light", "dark"] as const)),
    }),
    execute: async (args, api, context) => {
      if (api.env === undefined) return { output: [{ type: "text" as const, text: "No sandbox for this conversation." }], isError: true };
      const rig = await rigOf(api, context);
      const scope = await browserScope(api, context);
      const target = { ...browserTarget(rig ?? { probes: [] }), ...(scope === undefined ? {} : { scope }), ...(options.video === true ? { video: true } : {}) };
      // 開く前に、周りの部品と製品が動いていなければ起動する。relaunch なら今のコードで起動し直す。
      let restarted = false;
      if (args.action === "open" && rig?.launch !== undefined) {
        try {
          restarted = (await startProduct(api.env, rig, args.relaunch === true, context)) && args.relaunch !== true;
        } catch (error) {
          return { output: [{ type: "text" as const, text: `The product did not start: ${(error as Error).message}` }], isError: true };
        }
      }
      const { relaunch: _relaunch, ...rest } = args;
      const step = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as unknown as BrowserStep;
      const reply = await browse(api.env, step, target, context);
      // 頼まれずに起動し直したときは、そのことを知らせる。launch がデータを消す製品では、前に用意したデータが無くなっている。
      const text = `${restarted ? "[formica] The product was not running, so it was started again before opening; data set up before may be gone, and other helpers sharing this sandbox see the same restart.\n" : ""}${describeReply(reply)}`;
      if (reply.screenshot !== undefined) {
        const bytes = await readScreenshot(api.env, reply.screenshot, context);
        if (bytes !== undefined && bytes.byteLength <= MAX_IMAGE_BYTES) {
          return { output: [{ type: "text" as const, text }, { type: "image" as const, data: toBase64(bytes), mimeType: "image/png" }], isError: !reply.ok };
        }
      }
      return { output: [{ type: "text" as const, text }], isError: !reply.ok };
    },
  });

  const recordExploration = defineTool({
    name: "record_exploration",
    description:
      "Record the result of one exploration charter from the rig after you walked through it in the browser (or with probes). Say what you observed, not what you expected, and list the screenshots you took for it by the names you gave them. Record failed if anything in the charter's fail list happened.",
    parameters: obj({
      charter: str({ minLength: 1, maxLength: 64 }),
      verdict: oneOf(["passed", "failed"] as const),
      observed: str({ minLength: 10, maxLength: 2000 }),
      screenshots: arr(str({ maxLength: 500 }), { maxItems: 20 }),
    }),
    execute: async (args, api, context) => {
      const rig = await rigOf(api, context);
      const charter = rig?.explore?.find((c) => c.name === args.charter);
      if (charter === undefined) return { output: [{ type: "text" as const, text: `No charter ${args.charter}; charters: ${(rig?.explore ?? []).map((c) => c.name).join(", ") || "none"}` }], isError: true };
      const need = charter.screenshots ?? 1;
      if (args.screenshots.length < need) return { output: [{ type: "text" as const, text: `Charter ${charter.name} needs at least ${need} screenshot(s); take them with the browser tool and list their paths.` }], isError: true };
      // スクショは browser の道具で付けた名前か path で受け、sandbox に本当にあるかを確かめる。
      const scope = await browserScope(api, context);
      const paths = args.screenshots.map((s) => (s.startsWith("/") || api.env === undefined ? s : `${browserDir(api.env.cwd, scope)}/shots/${s.replace(/\.png$/, "")}.png`));
      if (api.env !== undefined) {
        for (const path of paths) {
          if ((await readScreenshot(api.env, path, context)) === undefined) return { output: [{ type: "text" as const, text: `There is no screenshot at ${path}; take it with the browser tool first.` }], isError: true };
        }
      }
      await options.onRecord?.(api, { charter: charter.name, verdict: args.verdict, observed: args.observed, screenshots: paths }, context);
      // 歩き回った作業ツリーを残す。Ralph は、そのあとに書き換えた作業ツリーでは、この記録を数えない。
      const tree = api.env === undefined ? undefined : await treeFingerprint(api.env, context).catch(() => undefined);
      return {
        output: [{ type: "text" as const, text: `Recorded charter ${charter.name} as ${args.verdict}.` }],
        details: { charter: charter.name, verdict: args.verdict, observed: args.observed, screenshots: paths, ...(tree === undefined ? {} : { tree }) },
      };
    },
  });

  return defineExtension({ name: "formica.browser", tools: [browser, recordExploration] });
}
