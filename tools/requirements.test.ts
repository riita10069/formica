import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const table = readFileSync(`${root}docs/requirements.md`, "utf8")
  .split("\n")
  .filter((line) => /^\| [A-Z]\d+ \|/.test(line))
  .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));

/** セルの「path の name」や「path の name と name」から、path と、その中にあるはずの名前を取り出す。 */
function references(cell: string): { path: string; names: string[] }[] {
  return cell.split("、").map((part) => {
    const at = part.indexOf(" の");
    const path = (at < 0 ? part : part.slice(0, at)).trim();
    const rest = at < 0 ? undefined : part.slice(at + 2).trim();
    const names = rest === undefined ? [] : rest.replace(/\s*の段$/, "").split(" と ").map((n) => n.trim());
    return { path, names };
  });
}

describe("docs/requirements.md", () => {
  it("lists requirements one per row with unique IDs", () => {
    expect(table.length).toBeGreaterThan(100);
    const ids = table.map((row) => row[0]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("has no unfinished row", () => {
    for (const row of table) expect(row[4], row[0]).toBe("済");
  });

  it("points every row at files that exist, and the names it cites are in them", () => {
    for (const [id, , implementation, test] of table) {
      for (const cell of [implementation!, test!]) {
        expect(cell, id).not.toBe("");
        for (const { path, names } of references(cell)) {
          expect(existsSync(`${root}${path}`), `${id}: ${path}`).toBe(true);
          // tools/check.sh の段は名前ではなく段の見出しなので、見出しの言葉が script にあることを確かめる。
          if (path === "tools/check.sh") {
            for (const name of names) expect(readFileSync(`${root}${path}`, "utf8"), `${id}: ${name}`).toContain(name);
            continue;
          }
          if (names.length === 0 || !path.includes(".")) continue;
          const text = readFileSync(`${root}${path}`, "utf8");
          for (const name of names) expect(text, `${id}: ${path} の ${name}`).toContain(name);
        }
      }
    }
  });

  it("names a test for every row", () => {
    for (const [id, , , test] of table) {
      expect(test, id).toMatch(/test|conformance|\.pg\.ts|e2e|\.tftest\.hcl|_test\.(go|rego)|check\.sh|promptfoo/);
    }
  });
});
