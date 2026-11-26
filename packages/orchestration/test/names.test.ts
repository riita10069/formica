import { describe, expect, it } from "vitest";
import { dispatchOf, namespaceOf, PRIORITY, repoOfDesk, taskQueueOf, workflowIdOf } from "../src/names.ts";

describe("dispatch", () => {
  it("puts collaboration with people first, issue work next, and evaluation and housekeeping last", () => {
    expect(dispatchOf("triage", "triage").priorityKey).toBe(PRIORITY.realtime);
    expect(dispatchOf("builder", "builder-acme-shop-3-234").priorityKey).toBe(PRIORITY.work);
    expect(dispatchOf("outer", "outer").priorityKey).toBe(PRIORITY.batch);
    expect(dispatchOf("judge", "replay-1").priorityKey).toBe(PRIORITY.batch);
  });

  it("shares work fairly by the repository a work session belongs to", () => {
    expect(dispatchOf("builder", "builder-acme-shop-3-234", "acme/shop").fairnessKey).toBe("acme/shop");
    expect(dispatchOf("builder", "builder-acme-shop-3-234").fairnessKey).toBe("builder");
    expect(dispatchOf("pm", "pm").fairnessKey).toBe("pm");
  });

  it("finds a work session's repository in the allowlist, since the name alone does not say where the owner ends", () => {
    const repos = ["aws-samples/foo", "Acme/Shop", "acme/store-web"];
    expect(repoOfDesk("builder-aws-samples-foo-3-1", repos)).toEqual({ repo: "aws-samples/foo", issue: 3 });
    expect(repoOfDesk("builder-Acme-Shop-3-1", repos)).toEqual({ repo: "Acme/Shop", issue: 3 });
    expect(repoOfDesk("planner-acme-store-web-9-12", repos)).toEqual({ repo: "acme/store-web", issue: 9 });
    // 名前が二つのリポジトリに合うときは決めない。
    expect(repoOfDesk("builder-aws-samples-foo-3-1", ["aws-samples/foo", "aws/samples-foo"])).toBeUndefined();
    expect(repoOfDesk("pm", repos)).toBeUndefined();
  });

  it("names one namespace and one task queue per role, and one workflow per session", () => {
    expect(namespaceOf("judge")).toBe("formica-judge");
    expect(namespaceOf("judge", "formica-evaluation")).toBe("formica-evaluation-judge");
    expect(taskQueueOf("builder")).toBe("formica-builder");
    expect(workflowIdOf("builder-acme-shop-3-234")).toBe("session:builder-acme-shop-3-234");
  });
});
