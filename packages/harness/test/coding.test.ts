import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { JustBashEnv } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { CodingExtension } from "../src/extensions/coding.ts";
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
});
