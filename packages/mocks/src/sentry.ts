import type { Server } from "node:http";
import { signSentry } from "@formica/connectors";
import { authorized, Router, unauthorized } from "./http.ts";

/** mock-sentry。差し込んだ issue を、本物と同じ形の webhook として署名を付けて送る。 */
export class MockSentry {
  readonly #options: { readonly webhookUrl?: string; readonly clientSecret: string; readonly adminToken: string };
  readonly delivered: { resource: string; status: number }[] = [];
  #server: Server | undefined;

  constructor(options: { readonly webhookUrl?: string; readonly clientSecret: string; readonly adminToken: string }) {
    this.#options = options;
  }

  async raise(issue: { id: string; title: string; culprit?: string; message?: string }): Promise<void> {
    if (this.#options.webhookUrl === undefined) return;
    const body = JSON.stringify({
      action: "created",
      data: { issue: { id: issue.id, title: issue.title, culprit: issue.culprit ?? "" }, event: { issue_id: issue.id, message: issue.message ?? "" } },
      installation: { uuid: "mock" },
    });
    const response = await fetch(this.#options.webhookUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sentry-hook-resource": "issue",
        "sentry-hook-signature": signSentry(this.#options.clientSecret, body),
        "request-id": crypto.randomUUID(),
      },
      body,
    }).catch(() => undefined);
    this.delivered.push({ resource: "issue", status: response?.status ?? 0 });
  }

  async listen(port: number, host = "127.0.0.1"): Promise<Server> {
    this.#server = await new Router()
      .on("POST", "/_mock/issues", async (request) => {
        if (!authorized(request.headers, this.#options.adminToken)) return unauthorized;
        await this.raise(request.json());
        return { status: 201 };
      })
      .listen(port, host);
    return this.#server;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => (this.#server === undefined ? resolve() : this.#server.close(() => resolve())));
  }
}
