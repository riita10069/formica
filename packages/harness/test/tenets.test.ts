import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { MemoryObjectStore } from "@formica/core";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { RequestDoc } from "../src/docs.ts";
import { createTenetsExtension, productTenetsKey } from "../src/extensions/tenets.ts";
import { fauxAssistantMessage, harnessWith } from "./helpers.ts";

async function promptOf(repo: string | undefined) {
  const fixed = new MemoryObjectStore();
  await fixed.put("tenets.md", "Agents act like colleagues.");
  await fixed.put(productTenetsKey("acme/shop"), "Never make clerks wait.");
  await fixed.put(productTenetsKey("acme/other"), "Other tenet.");
  const rules = () => ({ ...exampleRules, allowlist: { ...exampleRules.allowlist, repos: ["acme/shop", "acme/other", "acme/formica"] } });
  const role = defineExtension({ name: "role", sections: [section("role", () => "ROLE INSTRUCTIONS")] });
  const h = await harnessWith({ extensions: [createTenetsExtension({ fixed, rules, formicaRepo: "acme/formica" }), role] });
  try {
    if (repo !== undefined) {
      await h.harness.commit(async (tx) => {
        (await tx.doc(RequestDoc, h.root.id)).data = { repo };
      }, context);
    }
    let seen = "";
    h.faux.setResponses([
      (ctx) => {
        seen = JSON.stringify(ctx.messages);
        return fauxAssistantMessage("done");
      },
    ]);
    await (await h.root.submit({ type: "input", content: "go" }, context)).wait(context);
    return seen;
  } finally {
    await h.close();
  }
}

describe("tenets", () => {
  it("come first in every conversation, the product's for a task and every product's for a colleague", async () => {
    const desk = await promptOf("acme/shop");
    expect(desk).toContain("Never make clerks wait.");
    expect(desk).toContain("Agents act like colleagues.");
    expect(desk).not.toContain("Other tenet.");
    expect(desk.indexOf("These tenets come first")).toBeLessThan(desk.indexOf("ROLE INSTRUCTIONS"));
    const colleague = await promptOf(undefined);
    expect(colleague).toContain("Never make clerks wait.");
    expect(colleague).toContain("Other tenet.");
    expect(colleague).toContain("propose it in a GitHub issue");
  });
});
