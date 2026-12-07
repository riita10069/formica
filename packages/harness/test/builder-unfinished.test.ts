import { describe, expect, it } from "vitest";
import { unfinishedReason } from "../src/roles/builder.ts";

describe("why an item run ended without a result", () => {
  it("says the conversation ended without an answer, with its reason", () => {
    expect(unfinishedReason({ status: "unanswered", reason: "turn_limit" })).toContain("ended without an answer (turn_limit)");
  });
  it("quotes what the model said when it stopped before the checks passed", () => {
    expect(unfinishedReason({ status: "done", answer: "I walked the app door\nand ran out of room." })).toContain("saying: I walked the app door and ran out of room.");
  });
  it("says there was no answer at all", () => {
    expect(unfinishedReason(undefined)).toContain("gave no answer");
  });
});

import { MemoryObjectStore } from "@formica/core";
import { progressKey } from "../src/roles/builder-doc.ts";
import { stoppedPlanRefusal } from "../src/roles/builder.ts";

describe("taking an issue again after its plan stopped", () => {
  const setup = async (comments: { id: number; body: string; login: string }[]) => {
    const objects = new MemoryObjectStore();
    await objects.put(progressKey("acme/shop", 7), JSON.stringify({ plan: "p1", progress: { index: 6 }, stopped: { reason: "the plan stopped making progress at item 7", after: 10 } }));
    const github = { issueComments: () => Promise.resolve(comments.map((c) => ({ ...c, edited: false }))) };
    return { objects, github };
  };
  const trusted = (login: string) => login === "alice";

  it("refuses the same plan while only formica's App has written since", async () => {
    const { objects, github } = await setup([{ id: 11, body: "The builder released this issue", login: "formica-bot" }]);
    expect(await stoppedPlanRefusal(objects, github, "acme/shop", 7, "p1", trusted)).toContain("already stopped");
  });
  it("takes a new plan", async () => {
    const { objects, github } = await setup([]);
    expect(await stoppedPlanRefusal(objects, github, "acme/shop", 7, "p2", trusted)).toBeUndefined();
  });
  it("takes the same plan after a trusted person or the harness-improved mark", async () => {
    const person = await setup([{ id: 12, body: "try again", login: "alice" }]);
    expect(await stoppedPlanRefusal(person.objects, person.github, "acme/shop", 7, "p1", trusted)).toBeUndefined();
    const improved = await setup([{ id: 12, body: "<!-- formica:harness-improved -->\nfixed", login: "formica-bot" }]);
    expect(await stoppedPlanRefusal(improved.objects, improved.github, "acme/shop", 7, "p1", trusted)).toBeUndefined();
  });
});
