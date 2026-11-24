import type { Bus, FormicaEvent, ObjectStore } from "@formica/core";

/** 間引きのルール。formica 自身の書き込みへの反応と、使わない種類はバスに入れない。 */
export interface ConnectorRules {
  /** formica の GitHub App の login と Slack の bot の user ID。自分の発言を自分への反応として拾わない。 */
  readonly selfGitHub: readonly string[];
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
    // label を付けたイベントの actor は issue の作者で、formica が立てた issue なら formica になる。人が label を付けた
    // 反応なので、付けた人で照らす。
    const actor = event.labels?.[0]?.by ?? event.actor;
    // formica の GitHub App は Bot として届くので、人と bot のどちらの login も照らす。
    // CI の結果は formica の PR を待つ task に届けるものなので、送信者が formica でも落とさない。
    const github = actor.kind === "person" ? actor.github : actor.name === "github" ? actor.login : undefined;
    if (github !== undefined && this.#rules.selfGitHub.includes(github) && !event.type.startsWith("github.check_suite.")) return true;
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
