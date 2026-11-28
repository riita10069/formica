import type { Server } from "node:http";
import { authorized, Router, unauthorized } from "./http.ts";

interface Mail {
  readonly id: string;
  readonly subject: string;
  readonly bodyPreview: string;
  readonly receivedDateTime: string;
  readonly from: { emailAddress: { address: string } };
}

/** mock-outlook。Graph の delta query と同じ形で、前の deltaLink より後に届いたメールだけを返す。送る API は持たない。 */
export class MockOutlook {
  readonly #options: { readonly token: string; readonly adminToken: string };
  readonly #mail: Mail[] = [];
  #server: Server | undefined;
  #base = "";

  constructor(options: { readonly token: string; readonly adminToken: string }) {
    this.#options = options;
  }

  deliver(mail: { subject: string; body: string; from: string }): void {
    this.#mail.push({
      id: `AAMk${this.#mail.length + 1}`,
      subject: mail.subject,
      bodyPreview: mail.body,
      receivedDateTime: new Date().toISOString(),
      from: { emailAddress: { address: mail.from } },
    });
  }

  async listen(port: number, host = "127.0.0.1"): Promise<Server> {
    this.#server = await new Router()
      .on("GET", "/v1.0/me/mailFolders/inbox/messages/delta", (request) => {
        if (!authorized(request.headers, this.#options.token)) return { status: 401, body: { error: { code: "InvalidAuthenticationToken" } } };
        const after = Number(request.query.get("$deltatoken") ?? "0");
        const value = this.#mail.slice(after);
        // 0.0.0.0 で待ち受ける cluster の中の mock は、待ち受けた住所では届かない。呼び手が使った Host でリンクを返す。
        const asked = request.headers.host;
        const base = asked !== undefined && /^[A-Za-z0-9.-]+(:[0-9]{1,5})?$/.test(asked) ? `http://${asked}` : this.#base;
        return { status: 200, body: { value, "@odata.deltaLink": `${base}/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=${this.#mail.length}` } };
      })
      .on("POST", "/_mock/messages", (request) => {
        if (!authorized(request.headers, this.#options.adminToken)) return unauthorized;
        this.deliver(request.json());
        return { status: 201 };
      })
      .listen(port, host);
    this.#base = `http://${host}:${(this.#server.address() as { port: number }).port}`;
    return this.#server;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => (this.#server === undefined ? resolve() : this.#server.close(() => resolve())));
  }
}
