import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, inject, it } from "vitest";
import { createPool, createSchemaExclusively, migrate, waitForSchema } from "../src/index.ts";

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
      await client.query(`SET formica.app_password = '${app}'; SET formica.evaluation_password = '${evaluation}'`);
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
