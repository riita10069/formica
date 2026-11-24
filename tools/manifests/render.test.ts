import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error 素の JavaScript の道具で、型の宣言を持たない。
import { render, substitute, values } from "./render.mjs";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const outputs = JSON.parse(readFileSync(here("./terraform-output.example.json"), "utf8")) as Record<string, unknown>;
const instance = JSON.parse(readFileSync(here("../../deploy/instance.example.json"), "utf8")) as Record<string, unknown>;
type Table = Record<string, string>;
const table = (values as (o: unknown, i: unknown) => Table)(outputs, instance);

describe("render", () => {
  it("fills every placeholder in deploy from the Terraform outputs and the instance settings", () => {
    const out = mkdtempSync(join(tmpdir(), "render-"));
    (render as (d: string, t: Table, o: string) => number)(here("../../deploy"), table, out);
    const agents = readFileSync(join(out, "agents/agents.yaml"), "utf8");
    expect(agents).not.toMatch(/\$\{[A-Z]/);
    expect(agents).toContain("s3://formica-objects-000000000000");
    expect(agents).toContain("formica/fixed/evaluator:2026-11-24");
    expect(readFileSync(join(out, "jobs/evaluation.yaml"), "utf8")).toContain("'000000000000.dkr.ecr.ap-northeast-1.amazonaws.com/formica/fixed/evaluator:2026-11-24'");
  });

  it("refuses unknown placeholders and moving tags", () => {
    expect(() => (substitute as (t: string, v: Table, w: string) => string)("x: ${NOPE}", table, "x.yaml")).toThrow(/unknown or empty \$\{NOPE\}/);
    expect(() => (values as (o: unknown, i: unknown) => Table)(outputs, { ...instance, tags: { harness: "latest", sandbox: "a", operator: "a", evaluator: "a" } })).toThrow(/fixed tag/);
  });
});
