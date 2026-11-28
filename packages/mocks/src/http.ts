import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface MockRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingMessage["headers"];
  readonly body: Buffer;
  json<T>(): T;
}

export type Handler = (request: MockRequest, params: Record<string, string>) => Promise<MockResponse> | MockResponse;
export interface MockResponse {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

/** 小さな router。mock は formica が使う API の範囲だけを本物と同じ形で返せばよい。 */
export class Router {
  readonly #routes: { method: string; pattern: RegExp; keys: string[]; handler: Handler }[] = [];
  #fallback: ((request: IncomingMessage, response: ServerResponse) => boolean) | undefined;

  on(method: string, path: string, handler: Handler): this {
    const keys: string[] = [];
    const pattern = new RegExp(
      `^${path.replace(/:([a-zA-Z]+)/g, (_m, key: string) => {
        keys.push(key);
        return "([^/]+)";
      })}$`,
    );
    this.#routes.push({ method, pattern, keys, handler });
    return this;
  }

  /** git の smart HTTP のように、本文を流したまま扱う要求のための口。 */
  raw(fallback: (request: IncomingMessage, response: ServerResponse) => boolean): this {
    this.#fallback = fallback;
    return this;
  }

  listen(port: number, host: string): Promise<Server> {
    const server = createServer((request, response) => {
      if (this.#fallback?.(request, response) === true) return;
      void this.#handle(request, response);
    });
    return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://mock");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const mockRequest: MockRequest = {
      method: request.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      headers: request.headers,
      body,
      json: <T>() => JSON.parse(body.toString("utf8") || "{}") as T,
    };
    for (const route of this.#routes) {
      if (route.method !== mockRequest.method) continue;
      const match = route.pattern.exec(url.pathname);
      if (match === null) continue;
      const params = Object.fromEntries(route.keys.map((key, i) => [key, decodeURIComponent(match[i + 1]!)]));
      try {
        const result = await route.handler(mockRequest, params);
        const text = result.body === undefined ? "" : typeof result.body === "string" ? result.body : JSON.stringify(result.body);
        response.writeHead(result.status, { "content-type": "application/json", ...result.headers }).end(text);
      } catch (error) {
        response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ message: String(error) }));
      }
      return;
    }
    response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "Not Found" }));
  }
}

/** Bearer か、git が送る Basic の password のどちらかで、決めたトークンと一致するか。空のトークンでは誰も通さない。 */
export function authorized(headers: IncomingMessage["headers"], token: string): boolean {
  if (token === "") return false;
  const header = headers.authorization ?? "";
  let presented = "";
  if (header.startsWith("Bearer ") || header.startsWith("token ")) presented = header.slice(header.indexOf(" ") + 1);
  else if (header.startsWith("Basic ")) presented = Buffer.from(header.slice(6), "base64").toString("utf8").split(":").slice(1).join(":");
  const a = Buffer.from(presented);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const unauthorized: MockResponse = { status: 401, body: { message: "Bad credentials" } };
