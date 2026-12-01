import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { JustBashEnv } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { CodingExtension, generatedReason } from "../src/extensions/coding.ts";
import { applyEdits, formatLine, lineHash, outline, StaleAnchor } from "../src/extensions/hashline.ts";
import { harnessWith } from "./helpers.ts";

describe("hashline", () => {
  const file = "alpha\nbeta\ngamma\n";
  const anchor = (n: number, line: string) => `${n}:${lineHash(line)}`;

  it("replaces, deletes and inserts lines by their anchors", () => {
    const edited = applyEdits(file, [
      { anchor: anchor(1, "alpha"), content: "ALPHA" },
      { anchor: anchor(2, "beta"), content: "" },
      { anchor: anchor(3, "gamma"), insertAfter: true, content: "delta" },
    ]);
    expect(edited.text).toBe("ALPHA\ngamma\ndelta\n");
  });

  it("refuses an edit whose line changed since it was read", () => {
    expect(() => applyEdits(file, [{ anchor: `2:${lineHash("old")}`, content: "x" }])).toThrow(StaleAnchor);
  });

  it("refuses overlapping edits", () => {
    expect(() =>
      applyEdits(file, [
        { anchor: anchor(1, "alpha"), end: anchor(2, "beta"), content: "x" },
        { anchor: anchor(2, "beta"), content: "y" },
      ]),
    ).toThrow(/overlap/);
  });

  it("summarizes long files as an outline of declarations", () => {
    const long = ["export function a() {}", ...Array.from({ length: 500 }, (_, i) => `  x${i}`), "class B {}"].join("\n");
    const summary = outline(long, 10);
    expect(summary).toContain(formatLine(1, "export function a() {}"));
    expect(summary).toContain("class B {}");
    expect(summary).not.toContain("x42");
  });
});

describe("coding extension", () => {
  it("reads with anchors, edits by them, and finds and greps the result", async () => {
    const env = new JustBashEnv();
    getOrThrow(await env.writeFile("src/app.ts", "const a = 1;\nconst b = 2;\n", context));
    const h = await harnessWith({ extensions: [CodingExtension], env: () => env });
    try {
      const read = await h.call([{ name: "read", args: { path: "src/app.ts" } }]);
      expect(read.results[0]!.text).toBe(`1:${lineHash("const a = 1;")}|const a = 1;\n2:${lineHash("const b = 2;")}|const b = 2;`);
      const edit = await h.call([
        { name: "edit", args: { path: "src/app.ts", edits: [{ anchor: `2:${lineHash("const b = 2;")}`, content: "const b = 3;" }] } },
        { name: "grep", args: { pattern: "b = [0-9]" } },
        { name: "find", args: { pattern: "*.ts" } },
      ]);
      expect(edit.results[0]!.isError).toBe(false);
      expect(getOrThrow(await env.readTextFile("src/app.ts", context))).toBe("const a = 1;\nconst b = 3;\n");
      expect(edit.results[1]!.text).toContain("src/app.ts:2:const b = 3;");
      expect(edit.results[2]!.text).toContain("src/app.ts");
      const stale = await h.call([
        { name: "edit", args: { path: "src/app.ts", edits: [{ anchor: `2:${lineHash("const b = 2;")}`, content: "x" }] } },
      ]);
      expect(stale.results[0]!.isError).toBe(true);
      expect(stale.results[0]!.text).toContain("Read the file again");
      // find の path に式を渡しても、読むだけで何も消さない。
      await h.call([{ name: "find", args: { pattern: "*.ts", path: "-delete" } }]);
      expect(getOrThrow(await env.exists("src/app.ts", context))).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("cuts a grep's output that ends in an error as it cuts any other, and says how it ended", async () => {
    // grep -r は読めないファイルが一つあると、一致した行をすべて出したうえで 2 で終わる。
    const many = Array.from({ length: 300 }, (_, i) => `src/f${i}.ts:1:match`).join("\n");
    const env = Object.assign(new JustBashEnv(), {
      exec: (_command: string, options: { onOutput?: (chunk: string) => void }) => {
        options.onOutput?.(`${many}\ngrep: secret: Permission denied\n`);
        return Promise.resolve({ ok: true, value: { exitCode: 2 } });
      },
    });
    const h = await harnessWith({ extensions: [CodingExtension], env: () => env });
    try {
      const { results } = await h.call([{ name: "grep", args: { pattern: "match" } }]);
      expect(results[0]!.isError).toBe(true);
      expect(results[0]!.text.split("\n").length).toBeLessThan(210);
      expect(results[0]!.text).toContain("more; narrow the search");
      expect(results[0]!.text).toContain("(exit 2)");
    } finally {
      await h.close();
    }
  });

  it("stops a search that runs too long, keeps /proc out of a search from /, and says to narrow it", async () => {
    const commands: string[] = [];
    const env = Object.assign(new JustBashEnv(), {
      exec: (command: string, options: { onOutput?: (chunk: string) => void }) => {
        commands.push(command);
        options.onOutput?.("a.ts:1:match\n");
        return Promise.resolve({ ok: true, value: { exitCode: 124 } });
      },
    });
    const h = await harnessWith({ extensions: [CodingExtension], env: () => env });
    try {
      const { results } = await h.call([{ name: "grep", args: { pattern: "match", path: "/" } }]);
      expect(commands[0]).toMatch(/^timeout -k 5 60 grep .*--devices=skip --exclude-dir=proc/);
      expect(results[0]!.text).toContain("stopped after 60 seconds");
      await h.call([{ name: "grep", args: { pattern: "match" } }]);
      expect(commands[1]).not.toContain("--exclude-dir=proc");
    } finally {
      await h.close();
    }
  });

  it("refuses to edit or overwrite generated files, and still lets new files be written", async () => {
    expect(generatedReason("go.sum", undefined)).toContain("generated by a tool");
    expect(generatedReason("api/v1/zz_generated.deepcopy.go", undefined)).toContain("generated by a tool");
    expect(generatedReason("src/client.ts", "// Code generated by openapi-gen. DO NOT EDIT.\nexport {}")).toContain("says it is generated");
    expect(generatedReason("src/app.ts", "const a = 1;\n// later: @generated is mentioned far below".padStart(2000, " "))).toBeUndefined();
    const env = new JustBashEnv();
    getOrThrow(await env.writeFile("src/client.ts", "// Code generated by openapi-gen. DO NOT EDIT.\nexport const x = 1;\n", context));
    const h = await harnessWith({ extensions: [CodingExtension], env: () => env });
    try {
      const edit = await h.call([{ name: "edit", args: { path: "src/client.ts", edits: [{ anchor: `2:${lineHash("export const x = 1;")}`, content: "export const x = 2;" }] } }]);
      expect(edit.results[0]!.isError).toBe(true);
      expect(edit.results[0]!.text).toContain("run the generator");
      const write = await h.call([{ name: "write", args: { path: "src/client.ts", content: "hand written" } }, { name: "write", args: { path: "src/new.ts", content: "export {};" } }]);
      expect(write.results[0]!.isError).toBe(true);
      expect(write.results[1]!.isError).toBe(false);
      expect(getOrThrow(await env.readTextFile("src/client.ts", context))).toContain("DO NOT EDIT");
    } finally {
      await h.close();
    }
  });
});
