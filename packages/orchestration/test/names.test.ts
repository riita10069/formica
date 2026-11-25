import { describe, expect, it } from "vitest";
import { dispatchOf, namespaceOf, PRIORITY, taskQueueOf, workflowIdOf } from "../src/names.ts";

describe("dispatch", () => {
  it("puts collaboration with people first, issue work next, and evaluation and housekeeping last", () => {
    expect(dispatchOf("triage", "triage").priorityKey).toBe(PRIORITY.realtime);
    expect(dispatchOf("builder", "builder-acme-shop-3-234").priorityKey).toBe(PRIORITY.work);
    expect(dispatchOf("outer", "outer").priorityKey).toBe(PRIORITY.batch);
    expect(dispatchOf("judge", "replay-1").priorityKey).toBe(PRIORITY.batch);
  });

  it("shares work fairly by the repository a work session belongs to", () => {
    expect(dispatchOf("builder", "builder-acme-shop-3-234").fairnessKey).toBe("acme/shop");
    expect(dispatchOf("planner", "planner-acme-store-web-9-12").fairnessKey).toBe("acme/store-web");
    expect(dispatchOf("pm", "pm").fairnessKey).toBe("pm");
  });

  it("names one namespace and one task queue per role, and one workflow per session", () => {
    expect(namespaceOf("judge")).toBe("formica-judge");
    expect(namespaceOf("judge", "formica-evaluation")).toBe("formica-evaluation-judge");
    expect(taskQueueOf("builder")).toBe("formica-builder");
    expect(workflowIdOf("builder-acme-shop-3-234")).toBe("session:builder-acme-shop-3-234");
  });
});
