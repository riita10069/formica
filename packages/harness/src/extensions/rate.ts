import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import type { ModelLimit } from "@formica/storage-postgres";

/** LLM の呼び出しの窓。Aurora の上の ScalingStore が、どの Pod から呼んでもモデルごとの上限に収める。 */
export interface CallWindow {
  tryReserve(call: { readonly model: string; readonly role: string; readonly holder: string; readonly estimate: number }, limit: ModelLimit): Promise<number | undefined>;
  finish(id: number, used: number): Promise<void>;
}

export interface RateOptions {
  readonly window: CallWindow;
  readonly role: string;
  readonly holder: string;
  /** 固定層の scaling.models。モデルが無ければ絞らない。 */
  readonly limits: () => Readonly<Record<string, ModelLimit>> | undefined;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}

/** 送る前の見積もり。本文の文字数の四分の一を入力の token とし、出力は上限の max_tokens を見込む。Bedrock も最初は max_tokens で数える。 */
export function estimateTokens(payload: unknown): number {
  // 画像は base64 の文字列で送るが、モデルが数える token は大きさで決まり、文字の数の 1/4 よりずっと少ない。文字で数えると、スクショを
  // 持つ builder の一回が 1,000,000 token と見積もられ、使ったのは 13 万なのに窓を埋めて、builder の呼び出しが一分に一回になった。
  let images = 0;
  const text =
    JSON.stringify(payload, (_key, value: unknown) => {
      // Converse の画像は bytes の Uint8Array で入る。JSON にすると一 byte ごとの数の並びになり、さらに大きく見える。
      const bytes = ArrayBuffer.isView(value) && value.byteLength > 4_096;
      const buffer = typeof value === "object" && value !== null && (value as { type?: unknown }).type === "Buffer" && Array.isArray((value as { data?: unknown }).data) && (value as { data: unknown[] }).data.length > 4_096;
      const encoded = typeof value === "string" && value.length > 4_096 && BASE64.test(value.slice(0, 4_096));
      if (bytes || buffer || encoded) {
        images++;
        return "";
      }
      return value;
    }) ?? "";
  const body = payload as { inferenceConfig?: { maxTokens?: number }; max_tokens?: number } | undefined;
  const output = body?.inferenceConfig?.maxTokens ?? body?.max_tokens ?? 8_192;
  return Math.ceil(text.length / 4) + images * IMAGE_TOKENS + output;
}

/** 画像一枚の見積もり。Claude は長い辺 1568 px までの画像を、およそ幅 × 高さ / 750 token で数え、最大でおよそ 1600。 */
const IMAGE_TOKENS = 1_600;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** 本当に使った token。quota の数え方より多めに、入力、cache の書き込みと読み出し、出力をすべて数える。 */
export function usedTokens(usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined): number {
  return (usage?.input ?? 0) + (usage?.output ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
}

/**
 * LLM の呼び出しを、モデルごとの TPM と同時の数に収める extension。送る直前に窓に空きがあるかを確かめ、無ければ間を空けて
 * 待つ。答えが来たら、本当に使った token で記録を直す。Pod を増やしても TPM が足りなければ待つだけなので、KEDA も同じ上限で
 * Pod の数を抑える。
 */
export function createRateExtension(options: RateOptions) {
  return defineExtension({ name: "formica.rate", hooks: [hook(GenerationTask, rateHooks(options))] });
}

/** 送る直前と答えのあとの hook。会話ごとに、今の呼び出しの記録の ID を持つ。 */
export function rateHooks(options: RateOptions) {
  const pending = new Map<string, number>();
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return {
    beforeProviderRequest: async (request: { readonly model: { readonly id: string }; readonly payload: unknown }, api: { readonly conversationId: unknown }): Promise<undefined> => {
      const model = request.model.id;
      const limit = options.limits()?.[model];
      if (limit === undefined) return undefined;
      const key = String(api.conversationId);
      // 前の呼び出しが答えを返さずに終わっていれば、見積もりのまま閉じる。同時の数に残らないようにする。
      const previous = pending.get(key);
      if (previous !== undefined) {
        pending.delete(key);
        await options.window.finish(previous, 0).catch(() => undefined);
      }
      const estimate = estimateTokens(request.payload);
      let wait = 500;
      const started = Date.now();
      let warned = false;
      for (;;) {
        const id = await options.window.tryReserve({ model, role: options.role, holder: options.holder, estimate }, limit);
        if (id !== undefined) {
          pending.set(key, id);
          return undefined;
        }
        if (!warned && Date.now() - started > 60_000) {
          warned = true;
          options.log?.("waiting for the model's quota", { model, role: options.role });
        }
        await sleep(wait + Math.floor(Math.random() * wait));
        wait = Math.min(wait * 2, 5_000);
      }
    },
    afterResponse: async (message: { readonly usage?: Parameters<typeof usedTokens>[0] }, api: { readonly conversationId: unknown }): Promise<void> => {
      const key = String(api.conversationId);
      const id = pending.get(key);
      if (id === undefined) return;
      pending.delete(key);
      await options.window.finish(id, usedTokens(message.usage)).catch((error: unknown) => options.log?.("could not record the call", { error: String(error) }));
    },
  };
}

export interface CallBudgetOptions {
  /** 今の上限の USD。undefined なら絞らない。固定層の予算を呼び出しのたびに読み直す。 */
  readonly limit: () => number | undefined;
  /** この会話の属する単位がこれまでに使ったお金。session の記録を読むので重く、every 回に一度だけ呼ぶ。 */
  readonly spent: (api: { readonly conversationId: unknown }) => Promise<number>;
  /** spent を読み直す間隔の呼び出しの数。間の呼び出しは、答えの usage の cost を足して見積もる。既定は 10。 */
  readonly every?: number;
  /** 断るときの言葉に入れる、予算の名前。 */
  readonly name?: string;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}

/**
 * 予算を使い切った会話の、次のモデルの呼び出しを送る前に断る extension。builder は run と run の間でしか Issue の予算を
 * 確かめないので、一つの run の中でモデルが道具を呼び続けると、予算を越えても run が終わるまで払い続ける。呼び出しのたびに
 * session の記録を読むと重いので、every 回に一度だけ読み、間は答えが報告した cost を足して追う。
 */
export function createBudgetExtension(options: CallBudgetOptions) {
  return defineExtension({ name: "formica.budget", hooks: [hook(GenerationTask, budgetHooks(options))] });
}

/** 断るときの言葉。pi-ai は "out of budget" を試し直さない誤りと見なすので、断った呼び出しを backoff で何度も送り直さない。 */
export function budgetRefusal(name: string, spent: number, limit: number): string {
  return `out of budget: ${name} spent ${spent.toFixed(2)} USD, over its limit of ${limit} USD; formica refused the model call before sending it`;
}

export function budgetHooks(options: CallBudgetOptions) {
  const every = Math.max(1, Math.floor(options.every ?? 10));
  // 会話ごとに、最後に読んだ額にそのあとの答えが報告した額を足したものと、読んでからの呼び出しの数を持つ。
  const seen = new Map<string, { spent: number; calls: number }>();
  return {
    beforeProviderRequest: async (_request: unknown, api: { readonly conversationId: unknown }): Promise<undefined> => {
      const limit = options.limit();
      if (limit === undefined) return undefined;
      const key = String(api.conversationId);
      let state = seen.get(key);
      if (state === undefined || state.calls >= every) {
        const before = state;
        // 読めなければ前の見積もりのまま続ける。記録の読み取りが一度落ちただけで、ファクトリーのモデルの呼び出しを止めない。
        const spent = await options.spent(api).catch((error: unknown) => {
          options.log?.("could not read what the session spent", { error: String(error) });
          return before?.spent ?? 0;
        });
        state = { spent, calls: 0 };
        seen.set(key, state);
      }
      state.calls++;
      if (state.spent > limit) {
        options.log?.("refused a model call over budget", { conversation: key, spent: state.spent, limit });
        // 次の呼び出しでは読み直し、固定層が予算を上げたらすぐに通す。
        state.calls = every;
        throw new Error(budgetRefusal(options.name ?? "the task", state.spent, limit));
      }
      return undefined;
    },
    afterResponse: (message: { readonly usage?: { readonly cost?: { readonly total?: number } } }, api: { readonly conversationId: unknown }): void => {
      const state = seen.get(String(api.conversationId));
      const cost = message.usage?.cost?.total;
      if (state !== undefined && typeof cost === "number" && Number.isFinite(cost)) state.spent += cost;
    },
  };
}
