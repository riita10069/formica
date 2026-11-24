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
export interface ReplayOptions {
  readonly join?: string;
  /** 同じ一つの再生を受け取る、ほかの受け手。EventBridge では rule の ARN。 */
  readonly alsoTo?: readonly string[];
  readonly onStart?: (name: string) => Promise<void>;
}

export interface Bus {
  publish(event: FormicaEvent): Promise<void>;
  /** 最大 max 件を受け取る。無ければ waitMs まで待って空を返す。 */
  receive(max: number, waitMs: number): Promise<readonly Delivery[]>;
  /** archive に残ったイベントを、起きた順に返す。Harness Improvement Loop が新旧の formica に流し直す。 */
  /**
   * 過去のイベントの流れを読み出す。join を渡すと、自分では再生を始めず、ほかの process が始めた同じ名前の再生を受け取る。
   * onStart は、自分で始めた再生の名前を、受け取る側に知らせるのに使う。
   */
  replay(range: { readonly from: string; readonly to: string }, options?: ReplayOptions): AsyncIterable<FormicaEvent>;
  close(): Promise<void>;
}
