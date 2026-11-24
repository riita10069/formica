import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ObjectStore } from "@formica/core";

const run = promisify(execFile);

export interface AdoptionDecision {
  readonly allow: boolean;
  readonly reasons: readonly string[];
}

export interface Adoption {
  decide(loop: "outer" | "meta", input: Record<string, unknown>): Promise<AdoptionDecision>;
}

/**
 * 採用条件を OPA で評価する。条件は固定層の Rego で、ループの role からは書けない場所から読む。
 * どの判断も、入力、決定、ポリシーの digest を決定ログに残すので、Outer と Meta があとから自分の採否を読める。
 */
export class OpaAdoption implements Adoption {
  readonly #policies: () => Promise<Record<string, string>>;
  readonly #log: ObjectStore;
  readonly #opa: string;
  readonly #now: () => Date;

  constructor(options: {
    /** ファイル名から Rego の本文へ。固定層のオブジェクトストアから読む。 */
    readonly policies: () => Promise<Record<string, string>>;
    readonly log: ObjectStore;
    readonly opaPath?: string;
    readonly now?: () => Date;
  }) {
    this.#policies = options.policies;
    this.#log = options.log;
    this.#opa = options.opaPath ?? "opa";
    this.#now = options.now ?? (() => new Date());
  }

  async decide(loop: "outer" | "meta", input: Record<string, unknown>): Promise<AdoptionDecision> {
    const policies = await this.#policies();
    const dir = await mkdtemp(join(tmpdir(), "formica-opa-"));
    try {
      for (const [name, text] of Object.entries(policies)) {
        if (!/^[\w.-]+\.rego$/.test(name)) throw new Error(`Invalid policy name ${name}`);
        await writeFile(join(dir, name), text);
      }
      await writeFile(join(dir, "input.json"), JSON.stringify(input));
      const { stdout } = await run(this.#opa, ["eval", "--format", "json", "--data", dir, "--input", join(dir, "input.json"), `data.formica.adoption.${loop}.decision`]);
      const result = JSON.parse(stdout) as { result?: { expressions: { value: { allow: boolean; reasons: string[] } }[] }[] };
      const value = result.result?.[0]?.expressions[0]?.value;
      // 条件が評価できなかったときは採らない。採用条件の書き損じがループの変更を素通りさせないため。
      const decision: AdoptionDecision = value === undefined ? { allow: false, reasons: ["the adoption policy returned no decision"] } : { allow: value.allow === true, reasons: [...(value.reasons ?? [])].sort() };
      const digest = createHash("sha256").update(JSON.stringify(policies)).digest("hex");
      const at = this.#now().toISOString();
      await this.#log.put(`decisions/${loop}/${at}.json`, JSON.stringify({ at, loop, input, decision, policyDigest: digest }, null, 2));
      return decision;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
