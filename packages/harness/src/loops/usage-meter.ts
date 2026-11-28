import { gunzipSync } from "node:zlib";
import type { ObjectStore, UsageMeter } from "@formica/core";

/** モデルごとの値段。百万 token あたりの米ドル。固定層の prices.json に置き、評価される側は書けない。 */
export type ModelPrices = Readonly<
  Record<string, { readonly inputPerMTok: number; readonly outputPerMTok: number; readonly cacheReadPerMTok: number; readonly cacheWritePerMTok: number }>
>;

export function parsePrices(text: string | undefined): ModelPrices {
  if (text === undefined) throw new Error("The fixed layer has no prices.json; the scorer cannot count what a candidate spent");
  const raw = JSON.parse(text) as Record<string, Record<string, unknown>>;
  const out: Record<string, { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok: number; cacheWritePerMTok: number }> = {};
  // prompt cache から読んだ token と cache に書いた token は、Bedrock の記録で入力の token とは別に数えられる。値段が無いと
  // cache の分を数え落とし、長い context を読み直す候補ほど少なく見えるので、四つとも求める。
  const keys = ["inputPerMTok", "outputPerMTok", "cacheReadPerMTok", "cacheWritePerMTok"] as const;
  for (const [model, price] of Object.entries(raw)) {
    const values = keys.map((k) => price[k]);
    if (!values.every((v): v is number => typeof v === "number" && v >= 0)) throw new Error(`prices.json has no valid price for ${model}`);
    const [inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok] = values as [number, number, number, number];
    out[model] = { inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok };
  }
  return out;
}

interface InvocationRecord {
  readonly timestamp?: string;
  readonly modelId?: string;
  readonly identity?: { readonly arn?: string };
  readonly input?: { readonly inputTokenCount?: number; readonly cacheReadInputTokenCount?: number; readonly cacheWriteInputTokenCount?: number };
  readonly output?: { readonly outputTokenCount?: number };
}

const hours = (from: number, to: number): string[] => {
  const out: string[] = [];
  for (let t = Math.floor(from / 3_600_000) * 3_600_000; t <= to; t += 3_600_000) {
    const d = new Date(t);
    const pad = (n: number) => String(n).padStart(2, "0");
    out.push(`${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/${pad(d.getUTCHours())}/`);
  }
  return out;
};

/**
 * 評価される候補が使ったお金を、候補の手が届かない記録から数える。Bedrock の model invocation logging が、AWS の側で
 * 呼び手の ARN と token の数を書いた記録を、採点する Job だけが読める置き場に届ける。その時間の間に流す Job の役割が
 * 呼んだものを、固定層の値段で足す。Meta の候補はほかの評価と同じ時には流さないので、その時間の流す Job の役割の呼び出しは
 * すべて候補のもの。値段の無いモデルの呼び出しは数えられないので、無限に使ったことにして採らない。
 */
export async function meteredCost(options: {
  readonly logs: ObjectStore;
  /** AWSLogs/<account>/BedrockModelInvocationLogs/<region>/ のような、時刻の前までの置き場。 */
  readonly prefix: string;
  /** 流す Job の役割の名前。記録の identity.arn に assumed-role/<この名前>/ と出る。 */
  readonly roleName: string;
  readonly prices: ModelPrices;
  readonly from: number;
  readonly to: number;
}): Promise<number> {
  return (await readCost(options)).cost;
}

async function readCost(options: Parameters<typeof meteredCost>[0]): Promise<{ cost: number; records: number }> {
  let total = 0;
  let records = 0;
  const marker = `:assumed-role/${options.roleName}/`;
  for (const hour of hours(options.from, options.to)) {
    for (const key of await options.logs.list(`${options.prefix}${hour}`)) {
      if (!key.endsWith(".json.gz")) continue;
      const body = await options.logs.get(key);
      if (body === undefined) continue;
      const text = gunzipSync(body).toString("utf8").trim();
      // 一つの file に記録が一行ずつ並ぶ。配列で一つに入っていても読む。
      const entries = text.startsWith("[") ? (JSON.parse(text) as InvocationRecord[]) : text.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as InvocationRecord);
      for (const record of entries) {
        const at = Date.parse(record.timestamp ?? "");
        if (!(record.identity?.arn ?? "").includes(marker) || !(at >= options.from && at <= options.to)) continue;
        records++;
        const price = priceOf(options.prices, record.modelId);
        if (price === undefined) return { cost: Number.POSITIVE_INFINITY, records };
        const input = record.input ?? {};
        total +=
          ((input.inputTokenCount ?? 0) * price.inputPerMTok +
            (input.cacheReadInputTokenCount ?? 0) * price.cacheReadPerMTok +
            (input.cacheWriteInputTokenCount ?? 0) * price.cacheWritePerMTok +
            (record.output?.outputTokenCount ?? 0) * price.outputPerMTok) /
          1_000_000;
      }
    }
  }
  return { cost: total, records };
}

/**
 * Bedrock の呼び出しの記録で数える UsageMeter。記録は数分おきにまとめて届くので、読んだ値が二度続けて変わらなくなるまで
 * 間を空けて読み直す。一件も記録が無いときは、届いていないのか使っていないのかを見分けられないので、数えられないとする。
 */
type MeterOptions = Omit<Parameters<typeof meteredCost>[0], "from" | "to"> & { readonly settleMs: number; readonly pollMs: number; readonly maxWaitMs: number };

/**
 * 記録のモデルの値段。inference profile や基盤モデルを ARN で呼んだ記録は、modelId に ARN が書かれることがあるので、最後の
 * 「/」のあとの ID でも引く。引けなければ undefined を返し、数えられないものとして候補を採らない側に倒す。
 */
export function priceOf<P>(prices: Readonly<Record<string, P>>, modelId: string | undefined): P | undefined {
  if (modelId === undefined) return undefined;
  return prices[modelId] ?? (modelId.startsWith("arn:") ? prices[modelId.slice(modelId.lastIndexOf("/") + 1)] : undefined);
}

export class BedrockInvocationLogMeter implements UsageMeter {
  readonly #options: MeterOptions;

  constructor(options: MeterOptions) {
    this.#options = options;
  }

  async cost(window: { readonly from: number; readonly to: number }): Promise<number | undefined> {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    await sleep(this.#options.settleMs);
    const deadline = Date.now() + this.#options.maxWaitMs;
    let last = await readCost({ ...this.#options, ...window });
    while (Date.now() < deadline) {
      await sleep(this.#options.pollMs);
      const next = await readCost({ ...this.#options, ...window });
      if (next.records === last.records && next.cost === last.cost && next.records > 0) return next.cost;
      last = next;
    }
    return undefined;
  }
}
