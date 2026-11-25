import type { Bus, FormicaEvent, ObjectStore } from "@formica/core";

/**
 * 間引きのルール。formica の Slack の発言と、使わない種類はバスに入れない。formica の役割の GitHub App の書き込みは落とさない。
 * 役割どうしは GitHub の通知で互いの動きを知るので、ある役割のラベルやコメントは、ほかの役割への知らせになる。
 */
export interface ConnectorRules {
  /** formica の Slack の bot の user ID。自分の発言を自分への反応として拾わない。 */
  readonly selfSlack: readonly string[];
  /** 前方一致で落とす種類。 */
  readonly dropTypes: readonly string[];
}

/**
 * connector。どの送信元のイベントも同じ形にそろえ、ルールで間引き、本文はオブジェクトストアに置き、バスには参照だけを流す。
 * Pi Durable の signal の値は task の記録に入るので、大きなものは参照で送る。
 */
export class Connector {
  readonly #bus: Bus;
  readonly #objects: ObjectStore;
  readonly #rules: ConnectorRules;

  constructor(options: { readonly bus: Bus; readonly objects: ObjectStore; readonly rules: ConnectorRules }) {
    this.#bus = options.bus;
    this.#objects = options.objects;
    this.#rules = options.rules;
  }

  dropped(event: FormicaEvent): boolean {
    const actor = event.actor;
    if (actor.kind === "person" && actor.slack !== undefined && this.#rules.selfSlack.includes(actor.slack)) return true;
    return this.#rules.dropTypes.some((prefix) => event.type.startsWith(prefix));
  }

  async ingest(event: FormicaEvent, body: string | undefined): Promise<"published" | "dropped"> {
    if (this.dropped(event)) return "dropped";
    let published = event;
    if (body !== undefined && body !== "") {
      const key = `events/${encodeURIComponent(event.id)}`;
      await this.#objects.put(key, body);
      published = { ...event, bodyRef: key };
    }
    await this.#bus.publish(published);
    return "published";
  }
}
