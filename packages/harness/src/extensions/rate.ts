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
  const text = JSON.stringify(payload) ?? "";
  const body = payload as { inferenceConfig?: { maxTokens?: number }; max_tokens?: number } | undefined;
  const output = body?.inferenceConfig?.maxTokens ?? body?.max_tokens ?? 8_192;
  return Math.ceil(text.length / 4) + output;
}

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
