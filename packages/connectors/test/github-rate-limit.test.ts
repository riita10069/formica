import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { GitHubClient, GitHubError, rateLimitWaitMs } from "../src/index.ts";

const servers: Server[] = [];
afterEach(() => Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve())))));

/** 決めた応答を順に返す GitHub の偽物。最後の応答は 200。 */
async function github(answers: { status: number; headers?: Record<string, string> }[]): Promise<{ url: string; calls: () => number }> {
  let calls = 0;
  const server = createServer((_req, res) => {
    const answer = answers[calls] ?? { status: 200 };
    calls++;
    res.writeHead(answer.status, { "content-type": "application/json", ...(answer.headers ?? {}) });
    res.end(answer.status === 200 ? JSON.stringify({ number: 1, labels: [], state: "open", title: "t", body: "" }) : JSON.stringify({ message: "rate limited" }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, calls: () => calls };
}

describe("GitHub の rate limit", () => {
  it("断られたら GitHub が示す時間だけ待って送り直し、一度に待つのは一分まで", async () => {
    const mock = await github([{ status: 429, headers: { "retry-after": "2" } }, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "100" } }]);
    const waited: number[] = [];
    const client = new GitHubClient({ baseUrl: mock.url, token: () => Promise.resolve("t"), sleep: (ms) => (waited.push(ms), Promise.resolve()), now: () => 90_000 });
    expect((await client.getIssue("acme/shop", 1)).number).toBe(1);
    expect(waited).toEqual([2_000, 10_000]);
    expect(mock.calls()).toBe(3);
  });

  it("送り直すのは三度までで、それでも断られれば誤りにする。rate limit でない 403 は待たない", async () => {
    const limited = { status: 429, headers: { "retry-after": "1" } };
    const mock = await github([limited, limited, limited, limited]);
    const client = new GitHubClient({ baseUrl: mock.url, token: () => Promise.resolve("t"), sleep: () => Promise.resolve() });
    await expect(client.getIssue("acme/shop", 1)).rejects.toBeInstanceOf(GitHubError);
    expect(mock.calls()).toBe(4);
    const forbidden = await github([{ status: 403 }]);
    const waited: number[] = [];
    const plain = new GitHubClient({ baseUrl: forbidden.url, token: () => Promise.resolve("t"), sleep: (ms) => (waited.push(ms), Promise.resolve()) });
    await expect(plain.getIssue("acme/shop", 1)).rejects.toBeInstanceOf(GitHubError);
    expect(waited).toEqual([]);
  });

  it("待つ時間は retry-after、x-ratelimit-reset、一分の順に決める", () => {
    const response = (status: number, headers: Record<string, string>) => ({ status, headers: new Headers(headers) });
    expect(rateLimitWaitMs(response(200, {}), 0)).toBeUndefined();
    expect(rateLimitWaitMs(response(429, { "retry-after": "600" }), 0)).toBe(60_000);
    expect(rateLimitWaitMs(response(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "5" }), 4_500)).toBe(1_000);
    expect(rateLimitWaitMs(response(429, {}), 0)).toBe(60_000);
  });
});

describe("PR のレビュー", () => {
  it("百件を越えるレビューも、REST と GraphQL の頁を送って最後まで読む", async () => {
    const all = Array.from({ length: 130 }, (_, i) => ({ id: i + 1, user: { login: i === 129 ? "formica-judge[bot]" : "someone" }, state: "COMMENTED", body: "", commit_id: "a" }));
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        if (req.method === "GET") {
          const page = Number(new URL(req.url ?? "/", "http://x").searchParams.get("page") ?? "1");
          res.end(JSON.stringify(all.slice((page - 1) * 100, page * 100)));
          return;
        }
        const after = (JSON.parse(body) as { variables: { after: string | null } }).variables.after;
        const from = after === null ? 0 : Number(after);
        const nodes = all.slice(from, from + 100).map((r) => ({ databaseId: r.id, lastEditedAt: null, author: { login: r.user.login }, editor: null }));
        res.end(JSON.stringify({ data: { repository: { pullRequest: { reviews: { nodes, pageInfo: { hasNextPage: from + 100 < all.length, endCursor: String(from + 100) } } } } } }));
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const client = new GitHubClient({ baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: () => Promise.resolve("t") });
    const reviews = await client.listReviews("acme/shop", 1);
    expect(reviews).toHaveLength(130);
    // 百一件目より後のレビューも、書き換えを確かめられ、書き換えていないものとして読める。
    expect(reviews.at(-1)).toMatchObject({ user: { login: "formica-judge[bot]" }, edited: false });
  });
});
