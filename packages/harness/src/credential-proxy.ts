import { createServer, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import { gitHubAppToken } from "@formica/connectors";
import { isStopped, loopOf, QUARANTINE_LABEL, type AuditSink, type FixedLayerRules, type Role, type SecretSource, type SecurityEventKind } from "@formica/core";
import { autoMergeTarget, githubWriteRefusal, isGitHubWrite, pushedCommands, pushRefusal, repoOfGitHubPath, repoOfGitPath } from "./github-policy.ts";
import type { CallerVerifier } from "./mcp-proxy.ts";
import { ISSUE_HEADER, SESSION_HEADER, SESSION_ID } from "./session-scope.ts";

/** git は大きな要求の本文を gzip で送る。確かめるときは解いて読む。upstream へは受けたままを送る。 */
function gitBody(body: Buffer, encoding: string | string[] | undefined): Buffer {
  if (String(encoding ?? "").toLowerCase() !== "gzip") return body;
  try {
    return gunzipSync(body);
  } catch {
    return Buffer.alloc(0);
  }
}

async function readBody(request: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** pkt-line の並びのうち、最初の flush (0000) までが手元にあるか。形の崩れた長さを見たら、そこで読むのをやめる。 */
function commandsComplete(buffer: Buffer): boolean {
  let at = 0;
  while (at + 4 <= buffer.length) {
    const size = Number.parseInt(buffer.subarray(at, at + 4).toString("ascii"), 16);
    if (!Number.isFinite(size) || size === 0 || size < 4) return true;
    if (at + size > buffer.length) return false;
    at += size;
  }
  return false;
}

/**
 * git の push の本文の頭、ref を書き換える命令の pkt-line を最初の flush まで読み、残りの pack は読まずに返す。命令だけを確かめ、
 * pack は GitHub に流す。本文を丸ごと memory に読むと、release の branch のような大きな push で proxy が memory の上限で落ちた
 * (formica#15)。
 */
export async function readGitHead(request: AsyncIterable<unknown>): Promise<{ head: Buffer; rest?: AsyncIterator<unknown> }> {
  const iterator = request[Symbol.asyncIterator]();
  let head = Buffer.alloc(0);
  for (;;) {
    const next = await iterator.next();
    if (next.done === true) return { head };
    head = Buffer.concat([head, next.value as Buffer]);
    if (commandsComplete(head)) return { head, rest: iterator };
  }
}

/** 読んだ頭と、まだ読んでいない残りを、一つの流れにして送る。 */
function streamOf(head: Buffer, rest: AsyncIterator<unknown>): ReadableStream<Uint8Array> {
  let sentHead = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentHead) {
        sentHead = true;
        if (head.length > 0) return controller.enqueue(new Uint8Array(head));
      }
      const next = await rest.next();
      if (next.done === true) return controller.close();
      controller.enqueue(new Uint8Array(next.value as Buffer));
    },
    async cancel() {
      await rest.return?.();
    },
  });
}

/** 役割の harness が認証の proxy に名乗る projected ServiceAccount token の audience。ほかの用途の token を使い回させない。 */
export const CREDENTIAL_PROXY_AUDIENCE = "formica-credentials";

/**
 * 認証の proxy が代わりに名乗る upstream。github は GitHub の REST の API、git は git の smart HTTP、slack は Slack の Web API。
 * mock でも本物でも、URL だけが違う。
 */
export interface CredentialUpstreams {
  readonly github?: string;
  readonly git?: string;
  readonly slack?: string;
}

/** 役割ごとの秘密。github-token か、github-app-id と github-app-private-key と github-installation-id、slack-bot-token を持つ。 */
export type RoleSecrets = (role: string) => SecretSource;

/** 取り消し。PostgresGrantStore の revocations と同じ形。 */
export interface ProxyRevocation {
  readonly id: number;
  readonly kind: "session" | "role";
  readonly subject: string;
  readonly reason: string;
}

/** proxy が読む push の許しと取り消し。PostgresGrantStore の一部。 */
export interface ProxyGrants {
  allows(role: string, repo: string, ref: string, sessionId?: string): Promise<boolean>;
  revocations(): Promise<readonly ProxyRevocation[]>;
}

const ROLE_ACCOUNT = /^system:serviceaccount:([a-z0-9-]+):formica-([a-z]+)$/;

// 呼び手の名乗りと、upstream に渡すと困るものは写さない。content-encoding も落とす。fetch は圧縮された応答を展開して渡すので、
// そのまま写すと受け手が平文を解こうとして壊れる。session の頭は proxy のためのもので、upstream には渡さない。
const DROPPED = new Set(["authorization", "host", "cookie", "connection", "content-length", "content-encoding", "transfer-encoding", "keep-alive", "upgrade", "proxy-authorization", "set-cookie", SESSION_HEADER, ISSUE_HEADER]);
// 要求の本文は受けたままを送るので、要求の content-encoding は写す。落とすと、gzip の本文を upstream が平文として読む。
const DROPPED_REQUEST = new Set([...DROPPED].filter((h) => h !== "content-encoding"));

/** Slack の Web API は読むときも POST なので、書き込みの method を名前で見分ける。 */
export function isSlackWrite(path: string): boolean {
  const method = path.replace(/^\//, "").split("?")[0] ?? "";
  return /^(chat|reactions|files|pins|bookmarks|reminders|stars)\./.test(method) || /^conversations\.(create|invite|join|kick|leave|rename|archive|unarchive|setPurpose|setTopic|mark|close|open)$/.test(method);
}

/** Bearer か、git が送る Basic の password から、呼び手の token を取り出す。 */
export function callerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  if (header.startsWith("Bearer ")) return header.slice(7).trim() || undefined;
  if (header.startsWith("Basic ")) {
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const at = decoded.indexOf(":");
    return at < 0 ? undefined : decoded.slice(at + 1) || undefined;
  }
  return undefined;
}

/** installation の token の出し手と、最後に出した token。取り消しのときに GitHub の側でも失効させるため、最後の値を覚える。 */
interface TokenEntry {
  readonly get: () => Promise<string>;
  readonly app: boolean;
  last?: string;
}

/**
 * 役割の GitHub App と Slack の bot の認証情報を持ち、役割の代わりに名乗る proxy。Managed Agents の、harness に認証情報を
 * 一切知らせず vault と proxy が名乗る形に合わせた。harness は自分の ServiceAccount の token で proxy に名乗るだけで、App の
 * 秘密鍵も installation の token も Slack の token も、harness の process に入らない。
 *
 * 呼び手は TokenReview で確かめ、formica の namespace の formica-<役割> の ServiceAccount だけを通す。名乗った役割の秘密だけを
 * 使うので、builder の process は builder の App としてしか GitHub に書けない。どの道を呼べるかは App の権限が決め、Cedar の
 * 信頼ポリシーの確かめは今までどおり harness が書き込みの前に行う。既定では loopback にだけ bind し、Pod では ClusterIP の Service
 * の外には出さない。
 *
 * installation の token は役割とリポジトリの組ごとに出し、そのリポジトリにしか届かないよう絞る。一つの token が漏れても、
 * 届くのは一つのリポジトリだけになる。リポジトリを名指さない読み取りだけ、許したすべてのリポジトリに届く token を使う。
 *
 * 固定層の停止スイッチと、人が取り消した session と役割は、ここでも確かめる。harness の process のコードが停止スイッチを
 * 無視しても、書き込みはここで止まる。builder の push は、持っている Issue の branch の生きている許しがあるときだけ通す。
 * 許しの置き場が読めなければ通さない。通した書き込みと断った要求は、監査の記録に残す。
 */
export function startCredentialProxy(options: {
  readonly upstreams: CredentialUpstreams;
  readonly secrets: RoleSecrets;
  readonly verifier: CallerVerifier;
  readonly port: number;
  readonly host?: string;
  /** 役割の ServiceAccount のある namespace。 */
  readonly namespace?: string;
  /** GitHub App の installation の token が届くリポジトリの名前。App が owner のすべてのリポジトリに入っていても、ここに絞る。 */
  readonly repositories?: readonly string[];
  /** 固定層の規則。渡せば停止スイッチで書き込みを止め、/fixed-layer/stop で operator に停止スイッチを見せる。 */
  readonly rules?: () => FixedLayerRules;
  /** 今読んでいる固定層の版。監査の記録の行に残す。 */
  readonly policyVersion?: () => string | undefined;
  /** 監査の記録。渡せば、通した書き込みと断った要求を残す。 */
  readonly audit?: AuditSink;
  /** push の許しと取り消し。渡せば、builder の push は許しのある ref だけを通し、取り消された呼び手を断る。 */
  readonly grants?: ProxyGrants;
  /** 取り消しを読み直す間隔。 */
  readonly revocationPollMs?: number;
  /** 取り消しを最後に読めてから、これだけ過ぎたら置き場が読めないとみなし、書き込みを断る。 */
  readonly revocationStaleMs?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}): Promise<Server> {
  const call = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const namespace = options.namespace ?? "formica";
  const githubApi = (options.upstreams.github ?? "https://api.github.com").replace(/\/$/, "");
  const tokens = new Map<string, TokenEntry>();
  const tokenSource = async (role: string, repo: string | undefined): Promise<TokenEntry> => {
    const secrets = options.secrets(role);
    const key = await secrets.get("github-app-private-key").catch(() => "");
    if (key === "") return { get: () => secrets.get("github-token"), app: false };
    const installation = (await secrets.get("github-installation-id").catch(() => "")).trim();
    // リポジトリを名指す要求の token は、そのリポジトリにだけ届かせる。GitHub の repositories は owner を付けない名前で受ける。
    const repositories = repo === undefined ? options.repositories : [repo.split("/")[1]!];
    return {
      get: gitHubAppToken({ apiUrl: githubApi, appId: (await secrets.get("github-app-id")).trim(), privateKey: key, ...(installation === "" ? {} : { installationId: installation }), ...(repositories === undefined ? {} : { repositories }), fetch: call }),
      app: true,
    };
  };
  // installation の token は役割とリポジトリの組ごとに一つの出し手で持ち、切れる前に取り直す。
  const githubToken = async (role: string, repo: string | undefined): Promise<string> => {
    const key = `${role} ${repo ?? "*"}`;
    let entry = tokens.get(key);
    if (entry === undefined) {
      entry = await tokenSource(role, repo);
      tokens.set(key, entry);
    }
    const token = await entry.get();
    entry.last = token;
    return token;
  };
  /** 役割の token を手元から捨て、GitHub の側でも失効させる。取り消した呼び手が、手元に残った token で書けないようにする。 */
  const dropTokens = async (role: string) => {
    for (const [key, entry] of [...tokens.entries()]) {
      if (!key.startsWith(`${role} `)) continue;
      tokens.delete(key);
      if (!entry.app || entry.last === undefined) continue;
      await call(`${githubApi}/installation/token`, { method: "DELETE", headers: { authorization: `Bearer ${entry.last}`, accept: "application/vnd.github+json" } }).catch(() => undefined);
    }
  };

  // 取り消しは置き場を一定の間隔で読み、手元に写す。要求ごとに読むと、読み取りの多い役割で置き場を埋める。
  const revoked = { sessions: new Map<string, string>(), roles: new Map<string, string>(), seen: new Set<number>(), readAt: Number.NEGATIVE_INFINITY };
  const refreshRevocations = async () => {
    if (options.grants === undefined) return;
    const list = await options.grants.revocations();
    const sessions = new Map<string, string>();
    const roles = new Map<string, string>();
    for (const r of list) (r.kind === "session" ? sessions : roles).set(r.subject, r.reason);
    for (const r of list) {
      if (revoked.seen.has(r.id)) continue;
      revoked.seen.add(r.id);
      // 新しい取り消しが来たら、その役割の token を捨てる。session の取り消しでも、同じ役割の token を分け合っているので捨てる。
      const role = r.kind === "role" ? r.subject : /^([a-z]+)/.exec(r.subject)?.[1];
      if (role !== undefined) await dropTokens(role);
      options.log?.("revoked", { kind: r.kind, subject: r.subject, reason: r.reason });
    }
    revoked.sessions = sessions;
    revoked.roles = roles;
    revoked.readAt = now();
  };
  const pollMs = options.revocationPollMs ?? 5_000;
  const staleMs = options.revocationStaleMs ?? 30_000;
  const poll = options.grants === undefined ? undefined : setInterval(() => void refreshRevocations().catch((error: unknown) => options.log?.("could not read the revocations", { error: String(error) })), pollMs);
  poll?.unref();

  const record = (entry: { kind: SecurityEventKind; role: string; sessionId: string | undefined; subject: string; detail: Record<string, unknown> }) => {
    if (options.audit === undefined) return;
    const version = options.policyVersion?.();
    void options.audit
      .append({ kind: entry.kind, role: entry.role, subject: entry.subject, detail: entry.detail, ...(entry.sessionId === undefined ? {} : { sessionId: entry.sessionId }), ...(version === undefined ? {} : { policyVersion: version }) })
      .catch((error: unknown) => options.log?.("could not write the audit log", { kind: entry.kind, role: entry.role, error: String(error) }));
  };

  /** auto-merge を付ける PR を、役割の広い token で読む。隔離の印と、どのリポジトリの PR かを知るため。 */
  const pullRequestOf = async (role: string, nodeId: string): Promise<{ repo: string; labels: string[] } | undefined> => {
    const answer = await call(`${githubApi}/graphql`, {
      method: "POST",
      headers: { authorization: `Bearer ${await githubToken(role, undefined)}`, "content-type": "application/json", accept: "application/vnd.github+json" },
      body: JSON.stringify({ query: "query($id: ID!) { node(id: $id) { ... on PullRequest { repository { nameWithOwner } labels(first: 100) { nodes { name } } } } }", variables: { id: nodeId } }),
    });
    if (!answer.ok) return undefined;
    const data = (await answer.json()) as { data?: { node?: { repository?: { nameWithOwner?: string }; labels?: { nodes?: { name: string }[] } } | null } };
    const node = data.data?.node;
    if (node?.repository?.nameWithOwner === undefined) return undefined;
    return { repo: node.repository.nameWithOwner, labels: (node.labels?.nodes ?? []).map((l) => l.name) };
  };

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://proxy");
      if (url.pathname === "/healthz") return void response.writeHead(200).end("ok");
      // operator は固定層を読めないので、proxy が読んだ停止スイッチを見せる。秘密ではなく、ClusterIP の外には出ない。
      if (url.pathname === "/fixed-layer/stop") {
        if (options.rules === undefined) return void response.writeHead(404).end();
        return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(options.rules().stop));
      }
      // git は頭を足せないので、session は /s/<session>/ の道で受ける。ほかは x-formica-session の頭で受ける。
      const match = /^(?:\/s\/([^/]+))?\/(github|git|slack)(\/.*)?$/.exec(url.pathname);
      const kind = match?.[2] as keyof CredentialUpstreams | undefined;
      const upstream = kind === undefined ? undefined : options.upstreams[kind];
      if (match === null || kind === undefined || upstream === undefined) return void response.writeHead(404).end();
      const claimed = String(request.headers[SESSION_HEADER] ?? match[1] ?? "");
      const sessionId = SESSION_ID.test(claimed) ? claimed : undefined;
      const issueHeader = String(request.headers[ISSUE_HEADER] ?? "");
      const issue = /^\d{1,9}$/.test(issueHeader) ? Number(issueHeader) : undefined;
      const token = callerToken(request.headers.authorization);
      const caller = token === undefined ? undefined : await options.verifier.verify(token).catch(() => undefined);
      const account = caller === undefined ? null : ROLE_ACCOUNT.exec(caller.username);
      if (account === null || account[1] !== namespace) {
        if (caller !== undefined) options.log?.("refused a caller that is not a role", { caller: caller.username, kind });
        return void response.writeHead(401, { "www-authenticate": `Bearer realm="formica-credentials", audience="${CREDENTIAL_PROXY_AUDIENCE}"` }).end();
      }
      const role = account[2]!;
      const method = (request.method ?? "GET").toUpperCase();
      const rest = match[3] ?? "";
      const path = rest.split("?")[0]!;
      const receivePack = kind === "git" && /\/git-receive-pack$/.test(path);
      // git の push は命令の頭だけを読み、pack は流す。gzip の本文は git が postBuffer より小さいときだけ使うので、丸ごと読む。
      const gzipped = String(request.headers["content-encoding"] ?? "").toLowerCase() === "gzip";
      const streamed = receivePack && !gzipped && method !== "GET" && method !== "HEAD" ? await readGitHead(request) : undefined;
      const body = method === "GET" || method === "HEAD" ? undefined : streamed !== undefined ? streamed.head : await readBody(request);
      const text = streamed === undefined ? (body?.toString("utf8") ?? "") : "";
      const pushBody = receivePack ? gitBody(body ?? Buffer.alloc(0), request.headers["content-encoding"]) : undefined;
      const write = kind === "github" ? isGitHubWrite(method, path, text) : kind === "git" ? receivePack : isSlackWrite(path);
      const repo = kind === "github" ? repoOfGitHubPath(path) : kind === "git" ? repoOfGitPath(path) : undefined;
      const base = { method, path, ...(repo === undefined ? {} : { repo }), ...(issue === undefined ? {} : { issue }) };

      const refuse = (status: number, reason: string, eventKind: SecurityEventKind = "proxy_refusal"): void => {
        options.log?.("refused a request", { role, kind, path, reason, ...(sessionId === undefined ? {} : { sessionId }) });
        record({ kind: eventKind, role, sessionId, subject: repo ?? `${kind}${path}`, detail: { ...base, kind, reason, status } });
        response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ message: reason }));
      };

      // 人が取り消した役割と session は、読み取りも含めて断る。取り消しを読めないまま古くなったら、書き込みだけを断る。
      if (options.grants !== undefined) {
        const roleRevoked = revoked.roles.get(role);
        const sessionRevoked = sessionId === undefined ? undefined : revoked.sessions.get(sessionId);
        if (roleRevoked !== undefined) return refuse(403, `the ${role} role was revoked: ${roleRevoked}`);
        if (sessionRevoked !== undefined) return refuse(403, `the session ${sessionId!} was revoked: ${sessionRevoked}`);
        if (write && now() - revoked.readAt > staleMs) {
          // 一度読み直してみてから断る。起動した直後と、置き場が戻った直後に、次の巡回を待たずに通す。
          await refreshRevocations().catch(() => undefined);
          if (now() - revoked.readAt > staleMs) return refuse(503, "the revocations cannot be read, so writes are refused");
          const again = revoked.roles.get(role) ?? (sessionId === undefined ? undefined : revoked.sessions.get(sessionId));
          if (again !== undefined) return refuse(403, `revoked: ${again}`);
        }
      }
      // 固定層の停止スイッチ。役割のループか all が止まっていれば、書き込みは通さない。読み取りは通す。
      if (write && options.rules !== undefined) {
        let stopped: boolean;
        try {
          stopped = isStopped(options.rules(), loopOf(role));
        } catch {
          stopped = true;
        }
        if (stopped) return refuse(403, `the ${loopOf(role)} loop is stopped by the fixed layer`, "stop");
      }

      let credential: string;
      let tokenRepo = repo;
      // GitHub への書き込みは、名乗った役割に許されたものだけを通す。App が一つでも、合図を出せるのはその持ち主の役割だけ。
      const refused = kind === "github" ? githubWriteRefusal(role as Role, method, rest, text) : receivePack ? pushRefusal(role as Role, pushBody!) : undefined;
      if (refused !== undefined) return refuse(403, refused);
      const commands = pushBody === undefined ? [] : pushedCommands(pushBody);
      // builder の push は、持っている Issue の branch の生きている許しがあるときだけ通す。許しの置き場が読めなければ通さない。
      if (receivePack && role === "builder" && options.grants !== undefined && commands.length > 0) {
        if (repo === undefined) return refuse(403, "the push names no repository");
        for (const command of commands) {
          let allowed: boolean;
          try {
            allowed = await options.grants.allows(role, repo, command.ref, sessionId);
          } catch {
            return refuse(503, "the push grants cannot be read, so the push is refused");
          }
          if (!allowed) return refuse(403, `${role} holds no live grant to push ${command.ref} in ${repo}`);
        }
      }
      // auto-merge は、隔離の印の付いた PR には付けさせない。PR を読めなければ付けさせない。読めた PR のリポジトリの token で付ける。
      if (kind === "github" && path === "/graphql" && write) {
        const target = autoMergeTarget(text);
        if (target === undefined) return refuse(403, "a GraphQL mutation must name the pull request it changes");
        const pr = await pullRequestOf(role, target).catch(() => undefined);
        if (pr === undefined) return refuse(403, "the pull request for auto-merge cannot be read");
        if (pr.labels.includes(QUARANTINE_LABEL)) return refuse(403, `${pr.repo} pull request is labeled ${QUARANTINE_LABEL}; auto-merge is refused`);
        tokenRepo = pr.repo;
      }
      // リポジトリを名指さない書き込みは、どのリポジトリにも届く token を使わせない。
      if (write && kind !== "slack" && tokenRepo === undefined) return refuse(403, "a write must name its repository");
      if (kind !== "slack" && tokenRepo !== undefined && options.repositories !== undefined && !options.repositories.includes(tokenRepo.split("/")[1]!)) {
        return refuse(403, `${tokenRepo} is not one of the repositories formica works in`);
      }
      try {
        credential = kind === "slack" ? await options.secrets(role).get("slack-bot-token") : await githubToken(role, tokenRepo);
      } catch {
        // その役割に秘密が無ければ、その upstream には名乗らせない。
        options.log?.("refused a role without the credential", { role, kind });
        return void response.writeHead(403).end();
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        if (value === undefined || DROPPED_REQUEST.has(key.toLowerCase())) continue;
        headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      headers.set("authorization", kind === "git" ? `Basic ${Buffer.from(`x-access-token:${credential}`).toString("base64")}` : `Bearer ${credential}`);
      const answer = await call(`${upstream.replace(/\/$/, "")}${rest}${url.search}`, {
        method,
        headers,
        redirect: "manual",
        ...(body === undefined ? {} : streamed?.rest !== undefined ? { body: streamOf(streamed.head, streamed.rest), duplex: "half" } : { body }),
      }).catch(() => undefined);
      if (answer === undefined) {
        if (write) record({ kind: "proxy_write", role, sessionId, subject: repo ?? `${kind}${path}`, detail: { ...base, kind, status: 502 } });
        return void response.writeHead(502).end();
      }
      const out: Record<string, string> = {};
      answer.headers.forEach((value, key) => {
        if (!DROPPED.has(key.toLowerCase())) out[key] = value;
      });
      response.writeHead(answer.status, out);
      if (!write) {
        if (answer.body !== null) {
          for await (const chunk of answer.body) response.write(chunk);
        }
        return void response.end();
      }
      // 書き込みの応答は小さいので、読み切ってから返し、開いた PR の番号を監査の記録に残す。respond は、session が開いた PR を
      // この記録から拾う。
      const answered = Buffer.from(await answer.arrayBuffer());
      response.end(answered);
      const created = kind === "github" && method === "POST" && /^\/repos\/[^/]+\/[^/]+\/pulls$/.test(path) ? pullRequestNumber(answered) : undefined;
      record({
        kind: "proxy_write",
        role,
        sessionId,
        subject: tokenRepo ?? `${kind}${path}`,
        detail: { ...base, kind, status: answer.status, ...(commands.length === 0 ? {} : { refs: commands }), ...(created === undefined ? {} : { pullRequest: created }) },
      });
    })().catch(() => response.headersSent || response.writeHead(500).end());
  });
  server.on("close", () => {
    if (poll !== undefined) clearInterval(poll);
  });
  return (async () => {
    // 起動したときに一度読む。読めなくても起動し、読めるまで書き込みを断る。
    await refreshRevocations().catch((error: unknown) => options.log?.("could not read the revocations", { error: String(error) }));
    return new Promise<Server>((resolve) => server.listen(options.port, options.host ?? "127.0.0.1", () => resolve(server)));
  })();
}

function pullRequestNumber(body: Buffer): number | undefined {
  try {
    const value = (JSON.parse(body.toString("utf8")) as { number?: unknown }).number;
    return typeof value === "number" ? value : undefined;
  } catch {
    return undefined;
  }
}
