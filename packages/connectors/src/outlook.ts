import type { FormicaEvent } from "@formica/core";

interface GraphMessage {
  id: string;
  subject?: string;
  bodyPreview?: string;
  receivedDateTime?: string;
  from?: { emailAddress?: { address?: string } };
  "@removed"?: unknown;
}

/**
 * Outlook は Microsoft Graph の delta query で取りに行く。formica から外へ取りに行くので公開の口は要らず、
 * deltaLink を覚えておけば次は差分だけを取れる。読むだけで、送らない。
 */
export class OutlookDeltaPoller {
  readonly #baseUrl: string;
  readonly #token: () => Promise<string>;
  #next: string | undefined;

  constructor(options: { readonly baseUrl: string; readonly token: () => Promise<string>; readonly deltaLink?: string }) {
    this.#baseUrl = options.baseUrl.replace(/\/$/, "");
    this.#token = options.token;
    this.#next = options.deltaLink;
  }

  get deltaLink(): string | undefined {
    return this.#next;
  }

  /**
   * 差分を読み、handle が受け取り終えてから deltaLink を進める。handle が失敗したら deltaLink は前のままで、次の poll で同じ
   * 差分をもう一度読む。先に進めると、取り込めなかったメールを二度と読まない。
   */
  async poll(handle: (mail: { event: FormicaEvent; body: string | undefined }[]) => Promise<void> = () => Promise.resolve()): Promise<{ event: FormicaEvent; body: string | undefined }[]> {
    const out: { event: FormicaEvent; body: string | undefined }[] = [];
    let url = this.#next ?? `${this.#baseUrl}/v1.0/me/mailFolders/inbox/messages/delta`;
    while (true) {
      const response = await fetch(url, { headers: { authorization: `Bearer ${await this.#token()}` } });
      if (!response.ok) throw new Error(`Graph delta failed: ${response.status}`);
      const page = (await response.json()) as { value: GraphMessage[]; "@odata.nextLink"?: string; "@odata.deltaLink"?: string };
      for (const message of page.value) {
        if (message["@removed"] !== undefined) continue;
        out.push({
          event: {
            id: `outlook:${message.id}`,
            source: "outlook",
            type: "outlook.message",
            occurredAt: message.receivedDateTime ?? new Date().toISOString(),
            // メールの送り主は allowlist の GitHub の login や Slack の ID とは結べないので、信頼しない送信者として扱う。
            actor: { kind: "person" },
            refs: { mailbox: "inbox" },
          },
          body: [message.subject, message.bodyPreview].filter((p) => p !== undefined).join("\n"),
        });
      }
      if (page["@odata.nextLink"] !== undefined) {
        url = page["@odata.nextLink"];
        continue;
      }
      await handle(out);
      this.#next = page["@odata.deltaLink"] ?? this.#next;
      return out;
    }
  }
}
