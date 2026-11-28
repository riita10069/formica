import { createSign } from "node:crypto";

/**
 * 本物の GitHub App として名乗るトークンの出し手。App の秘密鍵で十分ほど効く JWT を作り、installation のトークンに替える。
 * installation のトークンは一時間で切れるので、切れる五分前に取り直し、取り直す間に来た呼び出しは同じ取り直しを待つ。
 * mock の GitHub は役割ごとの固定のトークンを受けるので、秘密鍵の無い役割はこれを使わない。
 */
export interface GitHubAppOptions {
  readonly apiUrl: string;
  readonly appId: string;
  readonly privateKey: string;
  /** installation の ID。省けば App の installation が一つだけのときにそれを使う。 */
  readonly installationId?: string;
  /**
   * installation の token が届くリポジトリの名前。owner を付けない。App が owner のすべてのリポジトリに入れられていても、
   * token はここに書いたリポジトリにしか届かない。省けば installation のすべてのリポジトリに届く。
   */
  readonly repositories?: readonly string[];
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

const REFRESH_BEFORE_MS = 5 * 60_000;

const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** App として名乗る JWT。GitHub は iat の時計のずれを見込んで、一分前から十分までを受ける。 */
export function appJwt(appId: string, privateKey: string, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const head = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = base64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${head}.${body}`);
  return `${head}.${body}.${signer.sign(privateKey).toString("base64url")}`;
}

export function gitHubAppToken(options: GitHubAppOptions): () => Promise<string> {
  const call = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const api = options.apiUrl.replace(/\/$/, "");
  let cached: { token: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  let installation = options.installationId;

  const asApp = async (method: string, path: string, body?: unknown) => {
    const response = await call(`${api}${path}`, {
      method,
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${appJwt(options.appId, options.privateKey, now())}`, "x-github-api-version": "2022-11-28", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`GitHub App ${options.appId}: ${method} ${path} returned ${response.status}`);
    const answer: unknown = await response.json();
    return answer;
  };

  const refresh = async () => {
    if (installation === undefined || installation === "") {
      const all = (await asApp("GET", "/app/installations")) as { id: number }[];
      if (all.length !== 1) throw new Error(`GitHub App ${options.appId} has ${all.length} installations; set its installation id`);
      installation = String(all[0]!.id);
    }
    const scope = options.repositories !== undefined && options.repositories.length > 0 ? { repositories: options.repositories } : undefined;
    const issued = (await asApp("POST", `/app/installations/${installation}/access_tokens`, scope)) as { token: string; expires_at: string };
    cached = { token: issued.token, expiresAt: Date.parse(issued.expires_at) };
    return issued.token;
  };

  return () => {
    if (cached !== undefined && cached.expiresAt - now() > REFRESH_BEFORE_MS) return Promise.resolve(cached.token);
    pending ??= refresh().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
