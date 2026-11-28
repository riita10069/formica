import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { GitHubClient } from "../src/index.ts";

const servers: Server[] = [];
afterEach(() => Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve())))));

/** Issue の events を百件ずつの頁で返す GitHub の偽物。読まれた頁の番号を書き残す。 */
async function events(all: { event: string; actor: { login: string } | null }[]): Promise<{ url: string; pages: number[] }> {
  const pages: number[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const page = Number(url.searchParams.get("page"));
    pages.push(page);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(all.slice((page - 1) * 100, page * 100)));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, pages };
}

const client = (url: string) => new GitHubClient({ baseUrl: url, token: () => Promise.resolve("t"), sleep: () => Promise.resolve() });

describe("reopenedBy", () => {
  it("returns who reopened the issue last, reading every page of its events", async () => {
    // 信頼する人が初めに開き直し、二頁目で信頼しない人が開き直す。最初の reopened を返すと、確かめが信頼する人の名で通る。
    const all = [
      { event: "reopened", actor: { login: "trusted" } },
      ...Array.from({ length: 120 }, () => ({ event: "labeled", actor: { login: "formica-pm[bot]" } })),
      { event: "reopened", actor: { login: "stranger" } },
    ];
    const mock = await events(all);
    expect(await client(mock.url).reopenedBy("acme/shop", 1)).toBe("stranger");
    expect(mock.pages).toEqual([1, 2]);
  });

  it("tells an issue never reopened from one reopened by a deleted account", async () => {
    expect(await client((await events([{ event: "closed", actor: { login: "x" } }])).url).reopenedBy("acme/shop", 1)).toBeUndefined();
    // 消えたアカウントは actor が null になる。信頼する人の名と取り違えないよう、空の名にする。
    expect(await client((await events([{ event: "reopened", actor: null }])).url).reopenedBy("acme/shop", 1)).toBe("");
  });
});
