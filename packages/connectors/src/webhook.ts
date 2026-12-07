import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { SecretSource } from "@formica/core";
import type { Connector } from "./connector.ts";
import { ciFailureBody, dependabotPullRequest, normalizeGitHub, securityAlertBody } from "./github.ts";
import { normalizeSentry, sentryBody } from "./sentry.ts";
import { verifyGitHubSignature, verifySentrySignature } from "./signature.ts";

/** 署名を確かめた本文の hash。header に頼らずに、同じ配送を一つに数える。 */
const bodyDigest = (body: string): string => createHash("sha256").update(body).digest("hex").slice(0, 32);

export interface WebhookRequest {
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

export interface WebhookResponse {
  readonly status: number;
  readonly body: string;
}

/**
 * 本文として渡す GitHub の文章。Issue と PR の題と本文、コメント、レビュー。信頼はイベントの actor で決まるので、actor が
 * 書いた部分だけを渡す。信頼する人が、信頼しない人の Issue にコメントしたときに、その Issue の題や本文を信頼する人の
 * 言葉として運ばない。書き手の分からない部分も渡さない。
 */
export function githubBody(payload: Record<string, unknown>, actor: string | undefined): string | undefined {
  if (actor === undefined) return undefined;
  type Part = { title?: string; body?: string | null; user?: { login?: string } } | undefined;
  const pick = (value: unknown) => value as Part;
  const by = (part: Part) => part?.user?.login === actor;
  const comment = pick(payload.comment);
  const review = pick(payload.review);
  const issue = pick(payload.issue) ?? pick(payload.pull_request);
  const said = comment ?? review;
  // Issue と PR の題と本文は、書き込める人なら誰でも後から書き換えられ、payload には書き換えた人が載らない。作者の言葉と
  // 言えるのは立てたときだけなので、opened のときだけ作者の言葉として渡す。ラベルを付けたときは、付けた人がその時の内容を
  // 認めたものとして渡し、信頼するかは付けた人で決める。reopened や edited では題と本文を渡さない。
  const action = payload.action;
  const own = (action === "opened" && by(issue)) || (action === "labeled" && (payload.sender as { login?: string } | undefined)?.login === actor);
  const parts = [own ? issue?.title : undefined, said !== undefined ? (by(said) ? said.body : undefined) : own ? issue?.body : undefined].filter(
    (p): p is string => typeof p === "string" && p !== "",
  );
  return parts.length === 0 ? undefined : parts.join("\n\n");
}

/**
 * webhook を一件受ける。署名を確かめ、通ったものだけを connector に渡す。署名の無い要求はバスに入る前に捨てる。
 * クラスタの中の受け口と、enable_public_webhooks を true にしたときの Lambda の両方がこれを使う。
 */
export async function handleWebhook(
  request: WebhookRequest,
  deps: { readonly connector: Connector; readonly secrets: SecretSource; readonly now?: () => string },
): Promise<WebhookResponse> {
  const now = (deps.now ?? (() => new Date().toISOString()))();
  if (request.path === "/webhooks/github") {
    const secret = await deps.secrets.get("github-webhook-secret").catch(() => "");
    if (!verifyGitHubSignature(secret, request.body, request.headers["x-hub-signature-256"])) {
      return { status: 401, body: "invalid signature" };
    }
    const name = request.headers["x-github-event"] ?? "";
    if (request.headers["x-github-delivery"] === undefined) return { status: 400, body: "missing delivery id" };
    const payload = JSON.parse(request.body) as Record<string, unknown>;
    // 配送の id の header は署名の外にある。署名済みの本文を header だけ替えて送り直されても一つに数え、見出しにも外の文字を
    // 載せないよう、イベントの id は署名した本文の hash から作る。
    const event = normalizeGitHub(name, bodyDigest(request.body), payload, now);
    if (event === undefined) return { status: 202, body: "ignored" };
    const actor = event.actor.kind === "person" ? event.actor.github : event.actor.kind === "system" ? event.actor.login : undefined;
    const body = event.type.startsWith("github.security_alert.")
      ? securityAlertBody(name, payload)
      : event.type === "github.ci.failed"
        ? ciFailureBody(payload)
        : event.type === "github.dependabot_pr.opened"
          ? `Dependabot opened a version update: ${dependabotPullRequest(payload)?.title ?? "?"}. Read it with read_dependabot_pr.`
          : githubBody(payload, actor);
    return { status: 202, body: await deps.connector.ingest(event, body) };
  }
  if (request.path === "/webhooks/sentry") {
    const secret = await deps.secrets.get("sentry-client-secret").catch(() => "");
    if (!verifySentrySignature(secret, request.body, request.headers["sentry-hook-signature"])) {
      return { status: 401, body: "invalid signature" };
    }
    const payload = JSON.parse(request.body) as Record<string, unknown>;
    // Request-ID と resource の header は署名の外にある。id は署名した本文の hash から作り、resource は知っている値だけを受ける。
    const event = normalizeSentry(request.headers["sentry-hook-resource"] ?? "", payload, now, bodyDigest(request.body));
    if (event === undefined) return { status: 202, body: "ignored" };
    return { status: 202, body: await deps.connector.ingest(event, sentryBody(payload)) };
  }
  return { status: 404, body: "not found" };
}

const MAX_BODY = 1024 * 1024;

async function readBody(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * クラスタの中で webhook を受ける HTTP の口。既定では loopback にだけ bind し、Pod では FORMICA_BIND_HOST で
 * Pod の network に広げる。外に出すのは ClusterIP の Service だけで、インターネットには公開しない。
 */
export function startWebhookServer(
  deps: Parameters<typeof handleWebhook>[1],
  options: { readonly port: number; readonly host?: string },
): Promise<Server> {
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      const body = await readBody(request);
      if (body === undefined) {
        response.writeHead(413).end();
        return;
      }
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(request.headers)) headers[key] = Array.isArray(value) ? value[0] : value;
      try {
        const result = await handleWebhook({ path: new URL(request.url ?? "/", "http://localhost").pathname, headers, body }, deps);
        response.writeHead(result.status, { "content-type": "text/plain" }).end(result.body);
      } catch {
        response.writeHead(500).end("error");
      }
    })();
  });
  return new Promise((resolve) => server.listen(options.port, options.host ?? "127.0.0.1", () => resolve(server)));
}
