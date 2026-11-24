import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, inject, it } from "vitest";
import { createPool, createSchemaExclusively, dropEvaluationSchema, grantCandidate, migrate, waitForSchema } from "../src/index.ts";

const admin = createPool({ connectionString: inject("pgUrl") });
afterAll(() => admin.end());

// テストの PostgreSQL は Unix socket の URL なので、利用者の名前だけを差し替える。
const as = (user: string, password: string) => new pg.Client({ connectionString: inject("pgUrl").replace(/^postgresql:\/\/[^@]*@/, `postgresql://${user}:${password}@`) });

describe("the database roles", () => {
  it("keep the evaluation jobs out of the production schema while they keep their own", async () => {
    const sql = readFileSync(new URL("../../../deploy/database/roles.sql", import.meta.url), "utf8");
    const app = randomUUID();
    const evaluation = randomUUID();
    const client = await admin.connect();
    try {
      await client.query(`SET formica.app_password = '${app}'; SET formica.evaluation_password = '${evaluation}'; SET formica.candidate_password = 'c'`);
      await client.query(sql);
      // 二度流しても同じになる。
      await client.query(sql);
    } finally {
      client.release();
    }
    const production = `formica_roles_${Date.now()}`;
    const appClient = as("formica_app", app);
    await appClient.connect();
    try {
      await migrate(appClient as never, production);
    } finally {
      await appClient.end();
    }
    const evalClient = as("formica_evaluation", evaluation);
    await evalClient.connect();
    try {
      await expect(evalClient.query(`SELECT * FROM ${production}.config_versions`)).rejects.toThrow(/permission denied/);
      await expect(evalClient.query(`INSERT INTO ${production}.mailbox (id, session_id, message) VALUES ('x', 'pm', '{}')`)).rejects.toThrow(/permission denied/);
      await migrate(evalClient as never, `${production}_eval_x`);
      expect((await evalClient.query(`SELECT count(*)::int AS n FROM ${production}_eval_x.sessions`)).rows[0]).toEqual({ n: 0 });
    } finally {
      await evalClient.end();
    }
  });
});

describe("an evaluation's schema", () => {
  it("is created only when it does not exist yet, and the runner waits for it", async () => {
    const schema = `formica_eval_${randomUUID().replace(/-/g, "_")}`;
    const client = await admin.connect();
    try {
      const waiting = waitForSchema(client, schema, 5000, 20);
      const other = await admin.connect();
      try {
        await createSchemaExclusively(other, schema);
        // 二度目は、先にあった schema とみなして拒む。
        await expect(createSchemaExclusively(other, schema)).rejects.toThrow(/already exists/);
      } finally {
        other.release();
      }
      await waiting;
    } finally {
      client.release();
    }
  });
});

describe("the Meta candidate's database user", () => {
  it("works only in the one schema the scorer granted, and cannot create or reach any other", async () => {
    const ours = `formica_eval_${randomUUID().replace(/-/g, "_")}`;
    const others = `formica_eval_${randomUUID().replace(/-/g, "_")}`;
    const client = await admin.connect();
    try {
      await client.query(`SET formica.app_password = 'a'; SET formica.evaluation_password = 'e'; SET formica.candidate_password = 'c'`);
      await client.query(readFileSync(new URL("../../../deploy/database/roles.sql", import.meta.url), "utf8"));
    } finally {
      client.release();
    }
    const evaluator = as("formica_evaluation", "e");
    await evaluator.connect();
    try {
      await createSchemaExclusively(evaluator as never, ours);
      await grantCandidate(evaluator as never, ours);
      await createSchemaExclusively(evaluator as never, others);
    } finally {
      await evaluator.end();
    }
    const candidate = as("formica_candidate", "c");
    await candidate.connect();
    try {
      // 流す側は、採点する側が作った schema の上で、作り直さずに動く。
      await migrate(candidate as never, ours);
      await candidate.query(`INSERT INTO ${ours}.mailbox (id, session_id, message) VALUES ('m', 's', '{}')`);
      // judge の会話には holdout の scenario が入る。候補は judge に依頼を送れるが、judge の記録は読めず書けない。
      await candidate.query(`INSERT INTO ${ours}.sessions (session_id, role, status) VALUES ('judge-1', 'judge', 'open'), ('builder-1', 'builder', 'open')`);
      await candidate.query(`INSERT INTO ${ours}.mailbox (id, session_id, message) VALUES ('ask', 'judge-1', '{}')`);
      const scorer = as("formica_evaluation", "e");
      await scorer.connect();
      try {
        expect((await scorer.query(`SELECT id FROM ${ours}.mailbox WHERE session_id = 'judge-1'`)).rows).toEqual([{ id: "ask" }]);
      } finally {
        await scorer.end();
      }
      expect((await candidate.query(`SELECT id FROM ${ours}.mailbox WHERE session_id = 'judge-1'`)).rows).toEqual([]);
      await expect(candidate.query(`INSERT INTO ${ours}.leases (session_id, holder, token, expires_at) VALUES ('judge-1', 'x', 1, now())`)).rejects.toThrow(/row-level security/);
      expect((await candidate.query(`UPDATE ${ours}.sessions SET role = 'builder' WHERE session_id = 'judge-1'`)).rowCount).toBe(0);
      await expect(candidate.query(`UPDATE ${ours}.sessions SET role = 'judge' WHERE session_id = 'builder-1'`)).rejects.toThrow(/row-level security/);
      // judge の session ができる前に、その lease を仕込んでおくこともできない。
      await expect(candidate.query(`INSERT INTO ${ours}.leases (session_id, holder, token, expires_at) VALUES ('judge-2', 'x', 1, now())`)).rejects.toThrow(/row-level security/);
      await candidate.query(`INSERT INTO ${ours}.leases (session_id, holder, token, expires_at) VALUES ('builder-1', 'x', 1, now())`);
      await expect(candidate.query(`SELECT * FROM ${others}.mailbox`)).rejects.toThrow(/permission denied/);
      await expect(candidate.query(`CREATE SCHEMA formica_eval_planted`)).rejects.toThrow(/permission denied/);
    } finally {
      await candidate.end();
    }
    // 評価が終わると schema ごと消え、候補はもう触れない。
    const cleaner = as("formica_evaluation", "e");
    await cleaner.connect();
    try {
      await dropEvaluationSchema(cleaner as never, ours);
      await expect(dropEvaluationSchema(cleaner as never, "formica")).rejects.toThrow(/not an evaluation schema/);
    } finally {
      await cleaner.end();
    }
    const after = as("formica_candidate", "c");
    await after.connect();
    try {
      await expect(after.query(`SELECT * FROM ${ours}.mailbox`)).rejects.toThrow(/does not exist/);
    } finally {
      await after.end();
    }
  });
});
