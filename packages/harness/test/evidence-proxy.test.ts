import { MemoryObjectStore } from "@formica/core";
import { MockGitHub } from "@formica/mocks";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startCredentialProxy } from "../src/credential-proxy.ts";
import { publishEvidence } from "../src/roles/builder.ts";

const port = (s: { address(): unknown }) => (s.address() as AddressInfo).port;

describe("evidence through the credential proxy", () => {
  it("pushes megabytes of screenshots and video to the evidence branch through the proxy", async () => {
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", apps: { "builder-app-token": "formica-builder[bot]" } });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const base = `http://127.0.0.1:${port(server)}`;
    const proxy = await startCredentialProxy({
      upstreams: { github: base, git: base, slack: base },
      secrets: () => ({ get: (name: string) => (name === "github-token" ? Promise.resolve("builder-app-token") : Promise.reject(new Error(name))) }),
      verifier: { verify: () => Promise.resolve({ username: "system:serviceaccount:formica:formica-builder" }) },
      port: 0,
      log: (m: string, f?: Record<string, unknown>) => console.log("PROXY", m, JSON.stringify(f)),
    });
    const objects = new MemoryObjectStore();
    try {
      const files = [];
      for (let i = 1; i <= 9; i++) {
        await objects.put(`e/1/shot-${i}.png`, randomBytes(100_000));
        files.push({ kind: "image", name: `shot-${i}.png`, key: `e/1/shot-${i}.png`, label: `shot ${i}`, bytes: 100_000 });
      }
      await objects.put("e/1/session-1.webm", randomBytes(300_000));
      files.push({ kind: "video", name: "session-1.webm", key: "e/1/session-1.webm", label: "session", bytes: 300_000 });
      await objects.put("e/1/manifest.json", JSON.stringify({ sha: "1".repeat(40), files, dropped: [] }));
      const git = { baseUrl: `http://127.0.0.1:${port(proxy)}/git`, token: () => Promise.resolve("builder-sa") };
      const comment = await publishEvidence(git, objects, { repo: "acme/shop", branch: "formica/evidence-issue-4", sha: "1".repeat(40), keys: ["e/1/manifest.json"], web: "https://github.com/acme/shop" });
      expect(comment).toMatch(/^<!-- formica:evidence -->/);
    } finally {
      proxy.close();
      await github.close();
    }
  }, 60_000);
});
