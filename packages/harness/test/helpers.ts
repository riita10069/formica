import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  Harness,
  MemoryStorage,
  ToolResultEntry,
  type Extension,
  type HarnessOptions,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { JsonObject } from "@earendil-works/pi-durable";

export { fauxAssistantMessage, fauxToolCall };

/** 偽のモデルで Harness を立て、決めた順にツールを呼ばせて結果を集める。 */
export async function harnessWith(options: {
  readonly extensions: readonly Extension[];
  readonly env?: (conversationId: number) => ExecutionEnv | Promise<ExecutionEnv>;
  readonly extra?: Partial<HarnessOptions>;
  /** 偽の provider の名前とモデル。extension にモデルを渡す試験は、harness を立てる前に名前を決める。最初のモデルが根の会話のモデル。 */
  readonly provider?: string;
  readonly models?: readonly string[];
}) {
  const faux = fauxProvider({
    provider: options.provider ?? `faux-${Math.random().toString(36).slice(2)}`,
    ...(options.models === undefined ? {} : { models: options.models.map((id) => ({ id })) }),
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  for (const extension of options.extensions) registry.install(extension);
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      ...(options.env === undefined ? {} : { env: ({ conversationId }) => options.env!(conversationId) }),
      ...options.extra,
    },
    context,
  );
  const model = { provider: faux.provider.id, modelId: faux.getModel().id };
  const root = await harness.root(context, { agent: { model } });
  return {
    harness,
    root,
    faux,
    model,
    /** 一つの input で、calls を一つずつ呼ばせてから答えさせ、ツールの結果の文章を返す。 */
    async call(calls: readonly { name: string; args: JsonObject }[], steps: FauxResponseStep[] = []) {
      faux.setResponses([
        ...calls.map((call) => fauxAssistantMessage(fauxToolCall(call.name, call.args), { stopReason: "toolUse" })),
        ...steps,
        fauxAssistantMessage("done"),
      ]);
      const settled = await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
      const { items } = await root.entries({ order: "ascending" }, 1000, undefined, context);
      const results = items
        .filter((entry) => ToolResultEntry.is(entry))
        .map((entry) => {
          const message = entry.model?.[0] as { content: { type: string; text?: string }[]; isError?: boolean };
          return { text: message.content.map((c) => c.text ?? "").join(""), isError: message.isError === true };
        });
      return { settled, results: results.slice(-calls.length) };
    },
    close: () => harness.close(context),
  };
}
