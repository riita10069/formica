import type { FormicaEvent } from "./events.ts";

/** バスから受け取った一件。ack するまでは、落ちても別の consumer にもう一度届く。 */
export interface Delivery {
  readonly event: FormicaEvent;
  ack(): Promise<void>;
  /** 処理できなかったものを後でもう一度届けさせる。 */
  retry(): Promise<void>;
}

/**
 * formica の bus。connector と inbox は EventBridge や SQS の API を直接呼ばず、これを通す。
 * いまの実装は EventBridge と SQS で、NATS JetStream と、テストのためのメモリの実装に差し替えられる。
 */
export interface Bus {
  publish(event: FormicaEvent): Promise<void>;
  /** 最大 max 件を受け取る。無ければ waitMs まで待って空を返す。 */
  receive(max: number, waitMs: number): Promise<readonly Delivery[]>;
  /** archive に残ったイベントを、起きた順に返す。Harness Improvement Loop が新旧の formica に流し直す。 */
  replay(range: { readonly from: string; readonly to: string }): AsyncIterable<FormicaEvent>;
  close(): Promise<void>;
}
