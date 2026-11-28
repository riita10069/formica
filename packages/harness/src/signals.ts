import { defineSignal } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str, unsafe } from "@earendil-works/pi-schema";
import type { JsonValue } from "@earendil-works/chord/json";

/**
 * 別の session に渡した依頼の返事。答えの文章と、ツールが ResultDoc に書いた値を持つ。
 * 依頼した task はこの signal で眠り、待つ間は Pod も sandbox も持たない。
 */
export const RemoteSettled = defineSignal({
  name: "formica.remote-settled",
  version: 1,
  schema: obj({
    status: oneOf(["done", "unanswered", "aborted"]),
    answer: opt(str()),
    reason: opt(str()),
    result: opt(unsafe<Record<string, JsonValue>>()),
  }),
});

export const SIGNALS = { [RemoteSettled.name]: RemoteSettled } as const;
