import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

describe("the rules that keep the fixed layer for humans", () => {
  it("asks a human code owner to review every path except the few Meta may merge, the same paths in CODEOWNERS and in Meta's Rego", () => {
    const owned = read(".github/CODEOWNERS")
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("#"))
      .map((line) => line.split(/\s+/));
    // 既定では、すべての path に人間の owner が付く。formica の GitHub App は owner に入れない。入れると Meta の改善役が自分で承認できる。
    expect(owned[0]).toEqual(["*", "@riita10069"]);
    for (const entry of owned) expect(entry.slice(1).some((owner) => owner.includes("[bot]") || owner.includes("formica")), entry[0]).toBe(false);
    // owner を外した path と、meta.rego が自動で merge させる path を一致させる。片方だけを広げると、どちらかの関門が抜ける。
    const rego = read("fixed-layer/examples/adoption/meta.rego");
    const automatic = [...(/automatic := \[([^\]]*)\]/.exec(rego)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => `/${m[1]}`);
    expect(automatic.length).toBeGreaterThan(0);
    expect(owned.slice(1).map(([p, ...owners]) => [p, owners.length])).toEqual(automatic.map((p) => [p, 0]));
    // 自動で merge できるのはファイルだけで、ディレクトリごとは許さない。新しいファイルは人間が決める。
    for (const path of automatic) expect(path.endsWith("/"), path).toBe(false);
  });

  it("lets Meta merge only files that no process but the builder's loads", () => {
    const rego = read("fixed-layer/examples/adoption/meta.rego");
    const automatic = new Set([...(/automatic := \[([^\]]*)\]/.exec(rego)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
    // builder の役割の入口のほかから、値として読み込むモジュールをたどる。型だけの import は動かないので数えない。
    const src = "packages/harness/src/";
    const imports = (file: string): string[] => {
      const text = read(file);
      const found: string[] = [];
      for (const m of text.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+"(\.[^"]+)"/gms)) found.push(m[1]!);
      for (const m of text.matchAll(/import\("(\.[^"]+)"\)/g)) found.push(m[1]!);
      const dir = file.slice(0, file.lastIndexOf("/") + 1);
      return found.map((rel) => new URL(rel, new URL(dir, root)).pathname.slice(new URL(root).pathname.length));
    };
    const reached = new Set<string>();
    const visit = (file: string) => {
      if (reached.has(file) || !file.startsWith(src)) return;
      reached.add(file);
      for (const next of imports(file)) if (!next.endsWith("roles/builder.ts")) visit(next);
    };
    for (const entry of ["main.ts", "index.ts", "mcp-proxy.ts"]) visit(`${src}${entry}`);
    for (const role of ["triage", "pm", "qa", "planner", "judge", "outer", "meta", "secretary"]) visit(`${src}roles/${role}.ts`);
    expect([...reached].filter((f) => automatic.has(f))).toEqual([]);
    // builder.ts そのものも、ほかの役割のファイルからは静的に読み込まない。読み込めば、その process でも builder のコードが動く。
    // runtime.ts は builder の役割の process でだけ、builder.ts を動的に読み込む。
    const statically = (file: string) => [...read(file).matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+"(\.[^"]+)"/gms)].map((m) => m[1]!);
    expect([...reached].filter((f) => statically(f).some((rel) => rel.endsWith("/builder.ts") || rel === "./builder.ts"))).toEqual([]);
  });

  it("gives the judge the same tenets the docs hold, so its final check reviews changes against them", () => {
    expect(read("fixed-layer/examples/tenets.md")).toBe(read("docs/tenets.md"));
  });

  it("checks the stop switch for the builder outside the code Meta may merge", () => {
    // builder.ts は guard を入れるかどうかも決められるので、止める確かめは自動で merge できない runtime と worker に置く。
    const automatic = read("fixed-layer/examples/adoption/meta.rego");
    expect(automatic).not.toMatch(/runtime\.ts|worker\.ts/);
    expect(read("packages/harness/src/runtime.ts")).toMatch(/role === "builder" \|\| role === "triage" \? \{ halted: \(\) => \(isStopped\(options\.rules\(\), "inner"\)/);
    expect(read("packages/harness/src/worker.ts")).toContain("this.#options.halted?.()");
  });

  it("requires code owner review on the default branch and lets only a human admin bypass it through a pull request", () => {
    const ruleset = JSON.parse(read(".github/rulesets/main.json")) as {
      enforcement: string;
      bypass_actors: unknown[];
      rules: { type: string; parameters?: { require_code_owner_review?: boolean } }[];
    };
    expect(ruleset.enforcement).toBe("active");
    // 人間の admin の role だけが、PR を通してなら条件を外して merge できる。人間の PR と revert は、formica の App の status を
    // 待たない。formica の App は bypass に入れない。
    expect(ruleset.bypass_actors).toEqual([{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "pull_request" }]);
    expect(ruleset.rules.find((r) => r.type === "pull_request")?.parameters?.require_code_owner_review).toBe(true);
  });

  it("lets GitHub merge formica's own pull requests only with CI and the scorer's status, and products' only with CI and the judge's status", () => {
    type Ruleset = { rules: { type: string; parameters?: { required_status_checks?: { context: string; integration_id?: string }[]; required_approving_review_count?: number; dismiss_stale_reviews_on_push?: boolean } }[] };
    const checks = (r: Ruleset) => (r.rules.find((x) => x.type === "required_status_checks")?.parameters?.required_status_checks ?? []).map((c) => c.context);
    const own = JSON.parse(read(".github/rulesets/main.json")) as Ruleset;
    expect(checks(own)).toEqual(expect.arrayContaining(["check", "formica/scorer"]));
    const product = JSON.parse(read("fixed-layer/examples/rulesets/product.json")) as Ruleset;
    expect((JSON.parse(read("fixed-layer/examples/rulesets/product.json")) as { bypass_actors: unknown[] }).bypass_actors).toEqual([{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "pull_request" }]);
    expect(checks(product)).toEqual(expect.arrayContaining(["check", "formica/judge"]));
    // status は、それを付ける App のものだけを数える。ほかの App や協力者が同じ context を付けても merge の条件にならない。
    const sources = (r: Ruleset) => Object.fromEntries((r.rules.find((x) => x.type === "required_status_checks")?.parameters?.required_status_checks ?? []).map((c) => [c.context, c.integration_id]));
    expect(sources(own)).toEqual({ check: "${CI_APP_ID}", "formica/scorer": "${SCORER_APP_ID}" });
    expect(sources(product)).toEqual({ check: "${CI_APP_ID}", "formica/judge": "${JUDGE_APP_ID}" });
    const review = product.rules.find((x) => x.type === "pull_request")?.parameters;
    // merge の条件は judge の App の status で、approve の数は求めない。一つの App ですべての役割を動かすと judge は builder と同じ名に
    // なり、GitHub は自分の PR への approve を断るので、approve を求めるとどの PR も merge されない。
    expect(review?.required_approving_review_count).toBe(0);
    expect(review?.dismiss_stale_reviews_on_push).toBe(true);
    // judge は humanReview のパスと tenets.md に触る PR を approve せずに人間に回し、status は success にする。製品の CODEOWNERS
    // に書いたそのパスを Code Owner のレビューに縛らないと、書き込める協力者の誰の approve でも auto-merge で入ってしまう。
    expect((review as { require_code_owner_review?: boolean } | undefined)?.require_code_owner_review).toBe(true);
    // App が push できる branch は formica/ の下だけ。既定の branch は PR でしか動かず、ほかの branch は作ることも更新することも
    // できない。bypass できるのは人間の admin の role だけで、formica の App は入れない。
    for (const path of [".github/rulesets/branches.json", "fixed-layer/examples/rulesets/branches.json"]) {
      const branches = JSON.parse(read(path)) as { conditions: { ref_name: { include: string[]; exclude: string[] } }; bypass_actors: { actor_type: string }[]; rules: { type: string }[] };
      expect(branches.conditions.ref_name, path).toEqual({ include: ["~ALL"], exclude: ["~DEFAULT_BRANCH", "refs/heads/formica/**", "refs/heads/revert-**"] });
      expect(branches.rules.map((x) => x.type).sort(), path).toEqual(["creation", "deletion", "update"]);
      expect(branches.bypass_actors.every((a) => a.actor_type === "RepositoryRole"), path).toBe(true);
    }
    // GitHub の Revert のボタンは revert-<番号>-<head の branch> を作り、builder の PR なら / を含む。** で / をまたいで当てる。
    // GitHub の Revert のボタンが作る revert- の branch は、書き込める人間の role だけが作れる。branches.json はこの branch を
    // 止めないので、ここで formica の App が作ったり書き換えたりできないようにする。App は repository の role を持たない。
    for (const path of [".github/rulesets/reverts.json", "fixed-layer/examples/rulesets/reverts.json"]) {
      const reverts = JSON.parse(read(path)) as { conditions: { ref_name: { include: string[] } }; bypass_actors: { actor_type: string }[]; rules: { type: string }[] };
      expect(reverts.conditions.ref_name.include, path).toEqual(["refs/heads/revert-**"]);
      expect(reverts.rules.map((x) => x.type).sort(), path).toEqual(["creation", "deletion", "update"]);
      expect(reverts.bypass_actors.every((a) => a.actor_type === "RepositoryRole"), path).toBe(true);
    }
    // formica/ の branch に書けるのは、formica のリポジトリでは Meta の App、製品のリポジトリでは builder の App と、人間の admin
    // だけ。協力者が builder の PR の branch に commit を積んだり、builder が Meta の候補の branch を書き換えたりできない。
    for (const [path, app] of [[".github/rulesets/work-branches.json", "${META_APP_ID}"], ["fixed-layer/examples/rulesets/work-branches.json", "${BUILDER_APP_ID}"]] as const) {
      const work = JSON.parse(read(path)) as { conditions: { ref_name: { include: string[] } }; bypass_actors: { actor_id: string | number; actor_type: string }[]; rules: { type: string }[] };
      expect(work.conditions.ref_name.include, path).toEqual(["refs/heads/formica/**"]);
      expect(work.rules.map((x) => x.type).sort(), path).toEqual(["creation", "deletion", "update"]);
      expect(work.bypass_actors.map((a) => a.actor_id), path).toEqual([app, 5]);
    }
    // ruleset が待つ check は、formica のリポジトリの CI の job の名前と同じ。CI は make check と同じ段を job に分けて流し、
    // どの段も漏らさない。
    const workflow = read(".github/workflows/check.yml");
    expect(workflow).toMatch(/^ {2}check:\n/m);
    expect(workflow).toContain("tools/check.sh ${{ matrix.steps }}");
    const all = /^steps=\(([^)]*)\)$/m.exec(read("tools/check.sh"))?.[1]?.split(" ") ?? [];
    const run = [...workflow.matchAll(/steps: "([^"]+)"/g)].flatMap((m) => m[1]!.split(" "));
    expect(all.length).toBeGreaterThan(10);
    expect([...new Set(run)].sort()).toEqual([...all].sort());
    // mock の GitHub も、同じ条件で merge する。
    const mocks = read("deploy/mocks/mocks.yaml");
    expect(mocks).toContain('FORMICA_MOCK_REQUIRED_APPROVERS, value: "*=${NAME}-judge[bot],${FORMICA_REPO}="');
    expect(mocks).toContain("formica/scorer=${NAME}-scorer[bot]");
    expect(mocks).toContain('FORMICA_MOCK_REQUIRED_STATUSES, value: "*=formica/judge,${FORMICA_REPO}=formica/scorer"');
    expect(mocks).toContain('FORMICA_MOCK_PUSHERS, value: "*=${NAME}-builder[bot],${FORMICA_REPO}=${NAME}-meta[bot]"');
  });
});
