import { mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubClient } from "@formica/connectors";
import { MockGitHub } from "@formica/mocks";
import { describe, expect, it } from "vitest";
import { releasedDesk } from "../src/runtime.ts";

const port = (server: Server) => (server.address() as { port: number }).port;

describe("stopping the builder's work outside the builder's code", () => {
  it("releases a desk once the builder no longer holds its issue or it is closed", async () => {
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", apps: { ghs_builder: "formica-builder[bot]", ghs_pm: "formica-pm[bot]" } });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const as = (token: string) => new GitHubClient({ baseUrl: `http://127.0.0.1:${port(server)}`, token: () => Promise.resolve(token) });
    const identity = { login: "formica-builder[bot]", github: as("ghs_builder"), git: { baseUrl: "", token: () => Promise.resolve("") } };
    const released = releasedDesk(identity, () => ["acme/shop"]);
    try {
      const issue = await github.openIssue("acme/shop", { title: "Search", body: "", user: "alice" });
      await as("ghs_builder").holdIssue("acme/shop", issue, "formica:held");
      expect(await released(`builder-acme-shop-${issue}-4`)).toBeUndefined();
      // 役割の会話や、ほかの形の名前の session には触れない。
      expect(await released("builder")).toBeUndefined();
      expect(await released(`builder-other-repo-${issue}-4`)).toBeUndefined();
      // ほかの人が付けた印は、builder が持つ印に数えない。
      await github.unlabel("acme/shop", issue, "formica:held", "formica-builder[bot]");
      await github.label("acme/shop", issue, "formica:held", "mallory");
      expect(await released(`builder-acme-shop-${issue}-4`)).toMatch(/no longer held/);
      await as("ghs_builder").releaseIssue("acme/shop", issue, "formica:held");
      await as("ghs_builder").holdIssue("acme/shop", issue, "formica:held");
      expect(await released(`builder-acme-shop-${issue}-4`)).toBeUndefined();
      // PM が止まった Issue から builder を降ろすと、その Issue の作業は止まる。
      await as("ghs_pm").releaseIssue("acme/shop", issue, "formica:held");
      expect(await released(`builder-acme-shop-${issue}-4`)).toMatch(/no longer held/);
    } finally {
      await github.close();
    }
  });

  it("releases a desk once the PM marks its held issue given up or blocked, and not when someone else does", async () => {
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", apps: { ghs_builder: "formica-builder[bot]", ghs_pm: "formica-pm[bot]" } });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const as = (token: string) => new GitHubClient({ baseUrl: `http://127.0.0.1:${port(server)}`, token: () => Promise.resolve(token) });
    const identity = { login: "formica-builder[bot]", github: as("ghs_builder"), git: { baseUrl: "", token: () => Promise.resolve("") } };
    const released = releasedDesk(identity, () => ["acme/shop"], "formica-pm[bot]");
    try {
      const issue = await github.openIssue("acme/shop", { title: "Search", body: "", user: "alice" });
      await as("ghs_builder").holdIssue("acme/shop", issue, "formica:held");
      await github.label("acme/shop", issue, "formica:gave-up", "mallory");
      expect(await released(`builder-acme-shop-${issue}-4`)).toBeUndefined();
      await github.unlabel("acme/shop", issue, "formica:gave-up", "mallory");
      await github.label("acme/shop", issue, "formica:gave-up", "formica-pm[bot]");
      expect(await released(`builder-acme-shop-${issue}-4`)).toMatch(/given up or blocked/);
    } finally {
      await github.close();
    }
  });
});
