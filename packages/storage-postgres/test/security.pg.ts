import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createPool, migrate, PostgresAuditLog, PostgresGrantStore, PostgresSessionDirectory } from "../src/index.ts";

const pool = createPool({ connectionString: inject("pgUrl") });
const schema = `formica_security_test_${Date.now()}`;
const audit = new PostgresAuditLog(pool, schema);
const grants = new PostgresGrantStore(pool, schema);
const directory = new PostgresSessionDirectory(pool, schema);

beforeAll(async () => {
  const client = await pool.connect();
  try {
    await migrate(client, schema);
  } finally {
    client.release();
  }
});
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.end();
});

describe("the audit log", () => {
  it("chains every row to the one before it and finds a row that was changed behind the triggers", async () => {
    await audit.append({ sessionId: "builder", role: "builder", kind: "tool_decision", subject: "start_issue", detail: { allowed: true }, policyVersion: "v1" });
    await audit.append({ sessionId: "builder", role: "builder", kind: "proxy_write", subject: "acme/app", detail: { method: "POST", path: "/repos/acme/app/pulls", status: 201 } });
    await audit.append({ role: "operator", kind: "revoke", subject: "builder" });
    const verified = await audit.verify();
    expect(verified).toMatchObject({ ok: true, rows: 3 });
    const rows = await audit.ofSession("builder");
    expect(rows.map((r) => r.kind)).toEqual(["tool_decision", "proxy_write"]);
    expect(rows[1]!.prevHash).toBe(rows[0]!.hash);
    expect(rows[0]!.policyVersion).toBe("v1");

    // 書き換えも消すことも、表の持ち主にさえ断る。
    await expect(pool.query(`UPDATE ${schema}.audit_log SET subject = 'x' WHERE id = 1`)).rejects.toThrow(/append-only|permission denied/);
    await expect(pool.query(`DELETE FROM ${schema}.audit_log WHERE id = 1`)).rejects.toThrow(/append-only|permission denied/);
    await expect(pool.query(`TRUNCATE ${schema}.audit_log`)).rejects.toThrow(/append-only|permission denied/);

    // trigger を外して書き換えられたとしても、確かめれば見つかる。テストの利用者は superuser なので、権限を戻して trigger を外す。
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`GRANT UPDATE ON ${schema}.audit_log TO CURRENT_USER`);
      await client.query(`ALTER TABLE ${schema}.audit_log DISABLE TRIGGER audit_log_no_update`);
      await client.query(`UPDATE ${schema}.audit_log SET detail = '{"allowed": false}' WHERE id = 1`);
      const broken = await new PostgresAuditLog(client as never, schema).verify();
      expect(broken).toMatchObject({ ok: false, brokenAt: 1 });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  it("ignores the id, time and hashes a writer passes and keeps one order under concurrent writers", async () => {
    await pool.query(`INSERT INTO ${schema}.audit_log (id, at, role, kind, prev_hash, hash) VALUES (999, '2000-01-01', 'pm', 'grant', 'forged', 'forged')`);
    await Promise.all(Array.from({ length: 20 }, (_, i) => audit.append({ role: "pm", kind: "tool_decision", subject: `t${i}` })));
    expect(await audit.verify()).toMatchObject({ ok: true });
    const forged = await pool.query<{ id: string; hash: string }>(`SELECT id, hash FROM ${schema}.audit_log WHERE kind = 'grant' AND role = 'pm'`);
    expect(Number(forged.rows[0]!.id)).not.toBe(999);
    expect(forged.rows[0]!.hash).not.toBe("forged");
  });
});

describe("push grants", () => {
  it("lets a session push only to the refs it holds, until it ends or is revoked", async () => {
    await directory.create({ sessionId: "builder", role: "builder" });
    await grants.grant({ sessionId: "builder", role: "builder", repo: "acme/app", refPrefixes: ["refs/heads/formica/issue-7", "refs/heads/formica/evidence-issue-7"], ttlMs: 60_000 });
    expect(await grants.allows("builder", "acme/app", "refs/heads/formica/issue-7")).toBe(true);
    expect(await grants.allows("builder", "acme/app", "refs/heads/formica/issue-7", "builder")).toBe(true);
    expect(await grants.allows("builder", "acme/app", "refs/heads/formica/issue-7", "other")).toBe(false);
    // 同じ名前で始まる別の Issue の branch には届かない。
    expect(await grants.allows("builder", "acme/app", "refs/heads/formica/issue-70")).toBe(false);
    expect(await grants.allows("builder", "acme/other", "refs/heads/formica/issue-7")).toBe(false);
    expect(await grants.allows("meta", "acme/app", "refs/heads/formica/issue-7")).toBe(false);

    expect(await grants.end({ sessionId: "builder", repo: "acme/app", refPrefix: "refs/heads/formica/evidence-issue-7" })).toBe(1);
    expect(await grants.allows("builder", "acme/app", "refs/heads/formica/evidence-issue-7")).toBe(false);

    await grants.revoke("session", "builder", "respond");
    expect(await grants.allows("builder", "acme/app", "refs/heads/formica/issue-7")).toBe(false);
    // 取り消された session に許しを足し直しても、取り消しを外すまで通らない。
    await grants.grant({ sessionId: "builder", role: "builder", repo: "acme/app", refPrefixes: ["refs/heads/formica/issue-8"], ttlMs: 60_000 });
    expect(await grants.allows("builder", "acme/app", "refs/heads/formica/issue-8")).toBe(false);
    expect((await grants.revocations()).map((r) => r.subject)).toContain("builder");
    await grants.lift("session", "builder");
    expect(await grants.allows("builder", "acme/app", "refs/heads/formica/issue-8")).toBe(true);
    expect((await grants.ofSession("builder")).length).toBe(3);
  });

  it("does not let an expired grant through", async () => {
    await grants.grant({ sessionId: "s-expired", role: "builder", repo: "acme/app", refPrefixes: ["refs/heads/formica/issue-9"], ttlMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await grants.allows("builder", "acme/app", "refs/heads/formica/issue-9")).toBe(false);
  });
});

describe("sessions", () => {
  it("record the fixed layer version they were opened under", async () => {
    await directory.create({ sessionId: "pm", role: "pm" });
    await directory.stampPolicy("pm", "abc");
    expect(await directory.policyOf("pm")).toBe("abc");
  });
});
