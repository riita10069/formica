import { describe, expect, it } from "vitest";
import { AgentSandboxProvider, claimName, LAST_USED_ANNOTATION, UNASSIGNED_CLAIM_MS, type KubeObject, type KubeObjects } from "../src/index.ts";

/** Agent Sandbox の controller の代わりに、claim に Sandbox を割り当てて Ready にする偽の API。 */
class FakeKube implements KubeObjects {
  readonly objects = new Map<string, KubeObject & { body?: Record<string, unknown> }>();
  readonly patches: { name: string; patch: object }[] = [];

  create(group: string, plural: string, body: object): Promise<void> {
    const metadata = (body as { metadata: { name: string } }).metadata;
    this.objects.set(`${plural}/${metadata.name}`, body as KubeObject);
    if (plural === "sandboxclaims") {
      const sandbox = `${metadata.name}-sbx`;
      this.objects.set(`${plural}/${metadata.name}`, { ...(body as KubeObject), status: { sandbox: { name: sandbox } } });
      this.objects.set(`sandboxes/${sandbox}`, {
        metadata: { name: sandbox, annotations: { "agents.x-k8s.io/pod-name": `${sandbox}-pod` } },
        spec: { operatingMode: "Running" },
        status: { conditions: [{ type: "Ready", status: "True" }] },
      });
    }
    return Promise.resolve();
  }

  get(_group: string, plural: string, name: string): Promise<KubeObject | undefined> {
    return Promise.resolve(this.objects.get(`${plural}/${name}`));
  }

  mergePatch(_group: string, plural: string, name: string, patch: object): Promise<void> {
    this.patches.push({ name, patch });
    const current = this.objects.get(`${plural}/${name}`)!;
    const spec = { ...current.spec, ...(patch as { spec?: object }).spec };
    const annotations = { ...current.metadata.annotations, ...(patch as { metadata?: { annotations?: Record<string, string> } }).metadata?.annotations };
    this.objects.set(`${plural}/${name}`, { ...current, metadata: { ...current.metadata, annotations }, spec });
    return Promise.resolve();
  }

  delete(_group: string, plural: string, name: string): Promise<void> {
    this.objects.delete(`${plural}/${name}`);
    return Promise.resolve();
  }
}

const provider = (api: FakeKube) =>
  new AgentSandboxProvider({
    api,
    namespace: "formica-sandbox",
    daemonPath: "/usr/local/bin/sandboxd",
    workdir: "/workspace",
    container: "sandbox",
    pollMs: 1,
  });

describe("AgentSandboxProvider", () => {
  it("claims from the warm pool, keeps the volume on shutdown, and reaches sandboxd through exec", async () => {
    const api = new FakeKube();
    const handle = await provider(api).claim("session-1:7", { pool: "node-toolchain", labels: { "formica.dev/role": "builder" } });
    const claim = api.objects.get(`sandboxclaims/${claimName("session-1:7")}`) as unknown as {
      metadata: { labels: Record<string, string> };
      spec: { warmPoolRef: { name: string }; lifecycle: { shutdownPolicy: string } };
    };
    expect(claim.spec.warmPoolRef.name).toBe("node-toolchain");
    expect(claim.spec.lifecycle.shutdownPolicy).toBe("Retain");
    expect(claim.metadata.labels["formica.dev/role"]).toBe("builder");
    const command = await handle.daemonCommand();
    expect(command.slice(2)).toEqual(["formica-sandbox", `${claimName("session-1:7")}-sbx-pod`, "sandbox", "--", "/usr/local/bin/sandboxd"]);
    expect(handle.workdir).toBe("/workspace");
  });

  it("suspends a sandbox to release compute and resumes it on the next claim", async () => {
    const api = new FakeKube();
    const sandboxes = provider(api);
    await sandboxes.claim("k", { pool: "p" });
    await sandboxes.pause("k");
    const sandbox = `${claimName("k")}-sbx`;
    expect(api.objects.get(`sandboxes/${sandbox}`)?.spec?.operatingMode).toBe("Suspended");
    await sandboxes.claim("k", { pool: "p" });
    expect(api.objects.get(`sandboxes/${sandbox}`)?.spec?.operatingMode).toBe("Running");
    await sandboxes.release("k");
    expect(api.objects.has(`sandboxclaims/${claimName("k")}`)).toBe(false);
  });

  it("waits after waking a sandbox until the controller has seen the change, instead of trusting the Ready left from before", async () => {
    const api = new FakeKube();
    const sandboxes = provider(api);
    await sandboxes.claim("w", { pool: "p" });
    const name = `${claimName("w")}-sbx`;
    // 止めたあとも、controller が見る前の Ready が generation 1 のまま残っている。起こすと generation が 3 に進む。
    const asleep = api.objects.get(`sandboxes/${name}`)!;
    api.objects.set(`sandboxes/${name}`, { ...asleep, metadata: { ...asleep.metadata, generation: 2 }, spec: { operatingMode: "Suspended" }, status: { conditions: [{ type: "Ready", status: "True", observedGeneration: 1 }] } });
    const patch = api.mergePatch.bind(api);
    api.mergePatch = async (group, plural, n, body) => {
      await patch(group, plural, n, body);
      const now = api.objects.get(`${plural}/${n}`)!;
      api.objects.set(`${plural}/${n}`, { ...now, metadata: { ...now.metadata, generation: 3 } });
      // controller は少しあとで新しい Pod を立て、起こした generation の Ready を書く。
      setTimeout(() => {
        const later = api.objects.get(`${plural}/${n}`)!;
        api.objects.set(`${plural}/${n}`, { ...later, metadata: { ...later.metadata, annotations: { "agents.x-k8s.io/pod-name": "woken-pod" } }, status: { conditions: [{ type: "Ready", status: "True", observedGeneration: 3 }] } });
      }, 30);
    };
    const handle = await sandboxes.claim("w", { pool: "p" });
    expect((await handle.daemonCommand())[3]).toBe("woken-pod");
  });

  it("does not count a claim whose sandbox is not assigned yet as paused, so the router tries again", async () => {
    const api = new FakeKube();
    // controller が sandbox をまだ割り当てていない claim。
    api.objects.set(`sandboxclaims/${claimName("late:1")}`, { metadata: { name: claimName("late:1") }, spec: {}, status: {} });
    await expect(provider(api).pause("late:1")).rejects.toThrow("no sandbox yet");
    // claim が無ければ、眠らせるものは無い。
    await expect(provider(api).pause("gone:1")).resolves.toBeUndefined();
    // 割り当てを待つ期限の何倍も割り当てられない claim は、この先も割り当てられないので消す。
    const old = new Date(Date.now() - UNASSIGNED_CLAIM_MS - 1000).toISOString();
    api.objects.set(`sandboxclaims/${claimName("never:1")}`, { metadata: { name: claimName("never:1"), creationTimestamp: old }, spec: {}, status: {} });
    await expect(provider(api).pause("never:1")).resolves.toBeUndefined();
    expect(api.objects.has(`sandboxclaims/${claimName("never:1")}`)).toBe(false);
  });

  it("stamps the claim with the time it was last used when it claims and pauses, so the operator does not collect a held claim", async () => {
    const api = new FakeKube();
    const sandboxes = provider(api);
    const handle = await sandboxes.claim("held:1", { pool: "p" });
    expect(handle.claim).toBe(claimName("held:1"));
    const stamp = () => api.objects.get(`sandboxclaims/${claimName("held:1")}`)?.metadata.annotations?.[LAST_USED_ANNOTATION];
    const created = stamp();
    expect(Date.parse(created ?? "")).toBeGreaterThan(Date.now() - 60_000);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await sandboxes.pause("held:1");
    const paused = stamp();
    expect(Date.parse(paused ?? "")).toBeGreaterThan(Date.parse(created ?? ""));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await sandboxes.claim("held:1", { pool: "p" });
    expect(Date.parse(stamp() ?? "")).toBeGreaterThan(Date.parse(paused ?? ""));
    // 書き直せなくても、sandbox は使える。
    api.mergePatch = (_group, plural, name, patch) => (plural === "sandboxclaims" ? Promise.reject(new Error("forbidden")) : FakeKube.prototype.mergePatch.call(api, _group, plural, name, patch));
    await expect(sandboxes.claim("held:1", { pool: "p" })).resolves.toMatchObject({ key: "held:1" });
    await expect(sandboxes.pause("held:1")).resolves.toBeUndefined();
  });

  it("derives DNS-safe, stable names from any key", () => {
    expect(claimName("a:b/c d")).toMatch(/^formica-[0-9a-f]{24}$/);
    expect(claimName("same")).toBe(claimName("same"));
  });
});
