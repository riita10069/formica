import { describe, expect, it } from "vitest";
import { MARKS, pmChangesOn } from "../src/extensions/github.ts";

const github = (comments: { login: string; body: string; edited?: boolean }[]) => ({
  issueComments: () => Promise.resolve(comments.map((c, i) => ({ id: i + 1, edited: false, ...c }))),
});

describe("pmChangesOn", () => {
  const body = (head: string) => `${MARKS.pmChanges}\nOn ${head}.\n\nSay why the button is red.\n<!-- formica:once:pm-changes:x -->`;

  it("reads the PM's request on the same head", async () => {
    expect(await pmChangesOn(github([{ login: "pm[bot]", body: body("abc") }]) as never, "o/r", 1, "pm[bot]", "abc")).toBe("Say why the button is red.");
  });

  it("ignores a request on another head, by someone else, or edited", async () => {
    expect(await pmChangesOn(github([{ login: "pm[bot]", body: body("old") }]) as never, "o/r", 1, "pm[bot]", "abc")).toBeUndefined();
    expect(await pmChangesOn(github([{ login: "someone", body: body("abc") }]) as never, "o/r", 1, "pm[bot]", "abc")).toBeUndefined();
    expect(await pmChangesOn(github([{ login: "pm[bot]", body: body("abc"), edited: true }]) as never, "o/r", 1, "pm[bot]", "abc")).toBeUndefined();
    expect(await pmChangesOn(github([{ login: "pm[bot]", body: body("abc") }]) as never, "o/r", 1, undefined, "abc")).toBeUndefined();
  });
});
