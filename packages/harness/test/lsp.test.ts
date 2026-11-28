import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { JustBashEnv, LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { CodingExtension } from "../src/extensions/coding.ts";
import { createLspExtension } from "../src/extensions/lsp.ts";
import { harnessWith } from "./helpers.ts";

const server = {
  language: "javascript",
  command: [process.execPath, fileURLToPath(new URL("./fixtures/fake-lsp.mjs", import.meta.url))],
  fileExtensions: [".js"],
};

describe("lsp extension", () => {
  it("answers definitions and references from a server running in the heavy sandbox and reports diagnostics on write", async () => {
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    const { env } = await router.heavy(`lsp-${Math.random()}`);
    getOrThrow(await env.writeFile("src/app.js", "function greet() {}\ngreet();\n", context));
    const h = await harnessWith({
      extensions: [CodingExtension, createLspExtension({ servers: [server], diagnosticsWaitMs: 2_000 })],
      env: () => env,
    });
    try {
      const found = await h.call([
        { name: "lsp_definition", args: { path: "src/app.js", line: 2, column: 2 } },
        { name: "lsp_references", args: { path: "src/app.js", line: 2, column: 2 } },
        { name: "write", args: { path: "src/app.js", content: "function greet() {}\nERROR_HERE\n" } },
      ]);
      expect(found.results[0]!.text).toBe("src/app.js:1:10");
      expect(found.results[1]!.text).toBe("src/app.js:1:10\nsrc/app.js:2:1");
      expect(found.results[2]!.text).toContain("Diagnostics:\nsrc/app.js:2:1 error found ERROR_HERE");
    } finally {
      await h.close();
      await router.close(context);
    }
  });

  it("explains that language servers need the heavy sandbox", async () => {
    const h = await harnessWith({ extensions: [createLspExtension({ servers: [server] })], env: () => new JustBashEnv() });
    try {
      const { results } = await h.call([{ name: "lsp_diagnostics", args: { path: "a.js" } }]);
      expect(results[0]).toEqual({ text: "Language servers run in the heavy sandbox; call provision first", isError: true });
    } finally {
      await h.close();
    }
  });
});
