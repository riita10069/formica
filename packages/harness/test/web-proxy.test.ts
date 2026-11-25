import type { AddressInfo } from "node:net";
import type { WebFetcher, WebSearch } from "@formica/core";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { startWebProxy, WebProxyClient } from "../src/web-proxy.ts";

describe("web proxy", () => {
  it("lets only the allowed service accounts search and read the sites the fixed layer lists", async () => {
    const search: WebSearch = { search: (query) => Promise.resolve([{ title: "fs", url: "https://nodejs.org/api/fs.html", text: `about ${query}` }]) };
    let opened = 0;
    const pages: Record<string, { url: string; text: string }> = {
      "https://nodejs.org/api/fs.html": { url: "https://nodejs.org/api/fs.html", text: "File system" },
      "https://nodejs.org/out": { url: "https://evil.example/", text: "secret" },
    };
    const fetcher: WebFetcher = {
      fetch: (url) => {
        opened++;
        return Promise.resolve(pages[url]!);
      },
    };
    const tokens: Record<string, string> = { builder: "system:serviceaccount:formica:formica-builder", judge: "system:serviceaccount:formica:formica-judge" };
    const server = await startWebProxy({
      search,
      fetch: fetcher,
      rules: () => ({ ...exampleRules, web: { fetchDomains: ["nodejs.org"] } }),
      verifier: { verify: (token) => Promise.resolve(tokens[token] === undefined ? undefined : { username: tokens[token] }) },
      callers: [tokens.builder!],
      port: 0,
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const builder = new WebProxyClient({ url, token: () => "builder" });
      expect(await builder.search("readFile")).toEqual([{ title: "fs", url: "https://nodejs.org/api/fs.html", text: "about readFile" }]);
      expect(await builder.fetch("https://nodejs.org/api/fs.html")).toMatchObject({ text: "File system" });
      // 続きを読むたびにブラウザを立てない。
      await builder.fetch("https://nodejs.org/api/fs.html");
      expect(opened).toBe(1);
      // 許されていないサイトと、許されたサイトから転送された先は、proxy が拒む。builder のコードはこの確かめを迂回できない。
      await expect(builder.fetch("https://evil.example/?code=secret")).rejects.toThrow(/not on the fixed layer/);
      await expect(builder.fetch("https://nodejs.org/out")).rejects.toThrow(/led to/);
      // 名乗れない呼び手と、許されていない ServiceAccount は通さない。
      await expect(new WebProxyClient({ url, token: () => "forged" }).search("x y")).rejects.toThrow(/401/);
      await expect(new WebProxyClient({ url, token: () => "judge" }).search("x y")).rejects.toThrow(/may not use the web/);
    } finally {
      server.close();
    }
  });
});
