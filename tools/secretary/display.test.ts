import { describe, expect, it } from "vitest";
// @ts-expect-error 素の JavaScript の道具で、型の宣言を持たない。
import { clean, lineOf } from "./display.mjs";

const cleanText = clean as (text: string) => string;
const line = lineOf as (message: { kind: string; date: string; text: string }) => string;

describe("the secretary CLI's display", () => {
  it("drops the C0 and C1 control characters a web page could use to rewrite the terminal, keeping newlines and tabs", () => {
    expect(cleanText("a\u001b[2J\u001b]0;owned\u0007b\u009bc\u0000\r")).toBe("a[2J]0;ownedbc");
    expect(cleanText("one\n\ttwo")).toBe("one\n\ttwo");
    expect(cleanText("日本語と emoji 🐜")).toBe("日本語と emoji 🐜");
  });

  it("labels formica's notes apart from what the person said", () => {
    expect(line({ kind: "note", date: "2026-12-08T09:00:00.000Z", text: "[Schedule] stand up" })).toBe("note (2026-12-08 09:00): [Schedule] stand up");
    expect(line({ kind: "user", date: "2026-12-08T09:00:00.000Z", text: "hi" })).toMatch(/^you /);
    expect(line({ kind: "talk", date: "2026-12-08T09:00:00.000Z", text: "hello\u001b[31m" })).toBe("secretary (2026-12-08 09:00): hello[31m");
  });
});
