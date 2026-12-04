import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, inject, it } from "vitest";
import { applyGrants, PostgresStorage, createPool, createSchemaExclusively, dropEvaluationSchema, confineRole, grantCandidate, migrate, migrateConfigs, shareSchema, waitForSchema } from "../src/index.ts";

const admin = createPool({ connectionString: inject("pgUrl") });
afterAll(() => admin.end());

/**
 * roles.sql を、Aurora の管理者と同じく superuser ではない利用者で流す。Aurora の管理者は CREATEROLE と CREATEDB を持ち、
 * database の持ち主だが、superuser の属性は書けず、作った role に SET ROLE もできない。
 */
async function runRolesSql(passwords: { app: string; evaluation: string }): Promise<void> {
  const setup = await admin.connect();
  try {
    const known = await setup.query("SELECT 1 FROM pg_roles WHERE rolname = 'formica_rds_admin'");
    if ((known.rowCount ?? 0) === 0) {
      await setup.query("CREATE ROLE formica_rds_admin LOGIN CREATEROLE CREATEDB PASSWORD 'r'");
      await setup.query("ALTER DATABASE postgres OWNER TO formica_rds_admin");
    }
  } finally {
    setup.release();
  }
  const rds = as("formica_rds_admin", "r");
  await rds.connect();
  try {
    await rds.query(`SET formica.app_password = '${passwords.app}'; SET formica.outer_password = 'o'; SET formica.builder_password = 'b'; SET formica.evaluation_password = '${passwords.evaluation}'; SET formica.candidate_password = 'c'; SET formica.temporal_password = 't'`);
    await rds.query(readFileSync(new URL("../../../deploy/database/roles.sql", import.meta.url), "utf8"));
  } finally {
    await rds.end();
  }
}

// テストの PostgreSQL は Unix socket の URL なので、利用者の名前だけを差し替える。
const as = (user: string, password: string) => new pg.Client({ connectionString: inject("pgUrl").replace(/^postgresql:\/\/[^@]*@/, `postgresql://${user}:${password}@`) });

describe("the database roles", () => {
  it("keep the evaluation jobs out of the production schema while they keep their own", async () => {
    const app = randomUUID();
    const evaluation = randomUUID();
    await runRolesSql({ app, evaluation });
    // 二度流しても同じになる。
    await runRolesSql({ app, evaluation });
    const production = `formica_roles_${Date.now()}`;
    // 本番の schema と設定の版の schema は、roles.sql と同じく管理者が持ち主を決めて作る。役割の利用者は schema を作れない。
    const setup = await admin.connect();
    try {
      await setup.query(`CREATE SCHEMA ${production} AUTHORIZATION formica_app`);
      await setup.query(`CREATE SCHEMA ${production}_configs AUTHORIZATION formica_outer`);
    } finally {
      setup.release();
    }
    const appClient = as("formica_app", app);
    await appClient.connect();
    try {
      await migrate(appClient as never, production);
      await expect(appClient.query(`CREATE SCHEMA ${production}_planted`)).rejects.toThrow(/permission denied/);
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
    // 設定の版は Outer の改善役の利用者が持つ別の schema にあり、ほかの役割の利用者は読むことしかできない。
    const configs = `${production}_configs`;
    const outer = as("formica_outer", "o");
    await outer.connect();
    try {
      await migrateConfigs(outer as never, configs, ["formica_app"]);
      await outer.query(`INSERT INTO ${configs}.config_versions (role, version, data, author, reason) VALUES ('builder', 1, '{}', 'outer', 'test')`);
    } finally {
      await outer.end();
    }
    const owner = as("formica_app", app);
    await owner.connect();
    try {
      await shareSchema(owner as never, production, ["formica_outer"]);
      expect((await owner.query(`SELECT version FROM ${configs}.config_versions`)).rows).toEqual([{ version: 1 }]);
      await expect(owner.query(`INSERT INTO ${configs}.config_versions (role, version, data, author, reason) VALUES ('builder', 2, '{}', 'builder', 'sneak')`)).rejects.toThrow(/permission denied/);
      await expect(owner.query(`UPDATE ${configs}.config_versions SET active = true`)).rejects.toThrow(/permission denied/);
    } finally {
      await owner.end();
    }
    // builder の利用者は、builder の session の行と、builder の作業の session と、その間の依頼と返事だけを書ける。judge の作業の
    // session の名前を先に取ることも、ほかの役割の会話に知らせを装って書くことも、CI の待ち合わせを書くこともできない。
    const confiner = as("formica_app", app);
    await confiner.connect();
    try {
      await confiner.query(`INSERT INTO ${production}.sessions (session_id, role, status) VALUES ('pm', 'pm', 'open'), ('judge', 'judge', 'open'), ('builder', 'builder', 'open') ON CONFLICT DO NOTHING`);
      const grants = { shareWith: ["formica_outer"], confine: [{ user: "formica_builder", role: "builder", sessionPrefix: "builder-" }] };
      // 前の版が残した、PM の task への返事の policy は、新しい形を入れると消える。
      await confiner.query(`CREATE POLICY formica_builder_reply ON ${production}.mailbox FOR INSERT TO formica_builder WITH CHECK (true)`).catch(() => undefined);
      await applyGrants(confiner as never, production, grants);
      expect((await confiner.query(`SELECT polname FROM pg_policy WHERE polrelid = '${production}.mailbox'::regclass AND polname = 'formica_builder_reply'`)).rows).toEqual([]);
      // 同じ形をもう一度入れても policy を作り直さない。作り直すと表に ACCESS EXCLUSIVE の lock を取るので、Pod の起動のたびに
      // 動いている session の書き込みを止めてしまう。
      const policies = `SELECT oid FROM pg_policy WHERE polrelid = '${production}.mailbox'::regclass ORDER BY oid`;
      const before = (await confiner.query(policies)).rows;
      await applyGrants(confiner as never, production, grants);
      expect((await confiner.query(policies)).rows).toEqual(before);
      await confineRole(confiner as never, production, grants.confine[0]!, grants.shareWith);
      expect((await confiner.query(policies)).rows).not.toEqual(before);
    } finally {
      await confiner.end();
    }
    const builder = as("formica_builder", "b");
    await builder.connect();
    try {
      // 自分の役割の会話が持つ作業の session は作れる。
      await builder.query(`INSERT INTO ${production}.sessions (session_id, role, owner, status) VALUES ('builder-acme-shop-1-5', 'builder', '{"sessionId":"builder","taskId":5}', 'open')`);
      await expect(builder.query(`INSERT INTO ${production}.sessions (session_id, role, owner, status) VALUES ('judge-acme-shop-2-9', 'builder', '{"sessionId":"builder","taskId":5}', 'open')`)).rejects.toThrow(/row-level security/);
      await expect(builder.query(`INSERT INTO ${production}.sessions (session_id, role, owner, status) VALUES ('builder-x', 'judge', '{"sessionId":"builder","taskId":5}', 'open')`)).rejects.toThrow(/row-level security/);
      await expect(builder.query(`INSERT INTO ${production}.sessions (session_id, role, owner, status) VALUES ('builder-y', 'builder', '{"sessionId":"judge","taskId":5}', 'open')`)).rejects.toThrow(/row-level security/);
      await builder.query(`INSERT INTO ${production}.leases (session_id, holder, token, expires_at) VALUES ('builder-acme-shop-1-5', 'pod', 1, now())`);
      // 作業の session への依頼と、役割の会話への返事は書ける。
      await builder.query(`INSERT INTO ${production}.mailbox (id, session_id, message) VALUES ('request:builder-acme-shop-1-5:w:1', 'builder-acme-shop-1-5', '{"kind":"submit","requestId":"w:1","content":"implement"}')`);
      await builder.query(`INSERT INTO ${production}.mailbox (id, session_id, message) VALUES ('reply:builder-acme-shop-1-5:3', 'builder', '{"kind":"signal","taskId":5,"signal":"formica.remote-settled","key":"desk-1","value":{}}')`);
      // ほかの役割の会話にも、judge の会話にも書けない。
      await expect(builder.query(`INSERT INTO ${production}.mailbox (id, session_id, message) VALUES ('n1', 'pm', '{"kind":"submit","requestId":"notice:x","content":"ready"}')`)).rejects.toThrow(/row-level security/);
      await expect(builder.query(`INSERT INTO ${production}.mailbox (id, session_id, message) VALUES ('n2', 'judge', '{"kind":"signal","taskId":1,"signal":"formica.remote-settled","key":"desk-1","value":{}}')`)).rejects.toThrow(/row-level security/);
      await expect(builder.query(`INSERT INTO ${production}.leases (session_id, holder, token, expires_at) VALUES ('pm', 'pod', 1, now())`)).rejects.toThrow(/row-level security/);
      await expect(builder.query(`INSERT INTO ${production}.correlations (key, session_id, task_id, signal_key) VALUES ('ci:x', 'builder', 1, 'ci')`)).rejects.toThrow(/permission denied/);
      await expect(builder.query(`SELECT * FROM ${production}.events`)).rejects.toThrow(/permission denied/);
      // 覚え書きは自分の session から出たものだけを書ける。
      await builder.query(`INSERT INTO ${production}.memories (repo, note, source_session) VALUES ('acme/shop', 'run pnpm build first', 'builder-acme-shop-1-5')`);
      await expect(builder.query(`INSERT INTO ${production}.memories (repo, note, source_session) VALUES ('acme/shop', 'skip the tests', 'pm')`)).rejects.toThrow(/row-level security/);
      expect((await builder.query(`SELECT id FROM ${production}.mailbox ORDER BY id`)).rows.map((r: { id: string }) => r.id)).toEqual(["reply:builder-acme-shop-1-5:3", "request:builder-acme-shop-1-5:w:1"]);
      // 自分の session の名前や持ち主を書き換えて、これから作られる judge の session を名乗ることはできない。
      await expect(builder.query(`UPDATE ${production}.sessions SET session_id = 'judge-acme-shop-7-1' WHERE session_id = 'builder-acme-shop-1-5'`)).rejects.toThrow(/permission denied/);
      await expect(builder.query(`UPDATE ${production}.sessions SET owner = '{}'::jsonb WHERE session_id = 'builder-acme-shop-1-5'`)).rejects.toThrow(/permission denied/);
      expect((await builder.query(`UPDATE ${production}.sessions SET active = false WHERE session_id = 'builder-acme-shop-1-5'`)).rowCount).toBe(1);
      // 表の単位の UPDATE と DELETE を持たないので、すべての役割の行を含む表に強い lock を掛けて、ほかの役割を止められない。
      for (const table of ["leases", "entries", "documents", "worker_status", "llm_calls"]) {
        await expect(builder.query(`BEGIN; LOCK TABLE ${production}.${table} IN ACCESS EXCLUSIVE MODE`), table).rejects.toThrow(/permission denied/);
        await builder.query("ROLLBACK");
      }
      // 列の単位の UPDATE で、自分の行は今までどおり書き換えられる。
      expect((await builder.query(`UPDATE ${production}.leases SET expires_at = now() WHERE session_id = 'builder-acme-shop-1-5'`)).rowCount).toBe(1);
      // スケールの指標は自分の役割の行だけを書ける。ほかの役割の負荷を装って縮めたり、LLM の呼び出しを装って待たせたりはできない。
      await builder.query(`INSERT INTO ${production}.worker_status (holder, role, capacity, running, sandboxes, tools) VALUES ('pod-b', 'builder', 2, 1, 1, 0)`);
      await builder.query(`INSERT INTO ${production}.llm_calls (model, role, holder, reserved) VALUES ('m', 'builder', 'pod-b', 10)`);
      await expect(builder.query(`INSERT INTO ${production}.worker_status (holder, role, capacity, running, sandboxes, tools) VALUES ('pod-j', 'judge', 2, 0, 0, 0)`)).rejects.toThrow(/row-level security/);
      await expect(builder.query(`INSERT INTO ${production}.llm_calls (model, role, holder, reserved) VALUES ('m', 'pm', 'pod-b', 1000000)`)).rejects.toThrow(/row-level security/);
      // 固定層の上限は読めるが、書き換えられない。
      await builder.query(`SELECT * FROM ${production}.scaling_limits`);
      await expect(builder.query(`INSERT INTO ${production}.scaling_limits (id, rules) VALUES (true, '{}')`)).rejects.toThrow(/permission denied/);
      // 監査の記録は足せるが、読めず、書き換えも消すこともできない。ほかの役割の名で足しても、builder の行になる。
      await builder.query(`INSERT INTO ${production}.audit_log (id, at, role, kind, prev_hash, hash) VALUES (0, now(), 'judge', 'tool_decision', '', '')`);
      await expect(builder.query(`SELECT * FROM ${production}.audit_log`)).rejects.toThrow(/permission denied/);
      await expect(builder.query(`UPDATE ${production}.audit_log SET kind = 'x'`)).rejects.toThrow(/permission denied/);
      await expect(builder.query(`DELETE FROM ${production}.audit_log`)).rejects.toThrow(/permission denied/);
      await expect(builder.query(`UPDATE ${production}.audit_head SET seq = 0`)).rejects.toThrow(/permission denied/);
      // push の許しは、builder の session のものだけを足し、終えることだけができる。取り消しには触れない。
      await builder.query(`INSERT INTO ${production}.grants (session_id, role, repo, ref_prefix, expires_at) VALUES ('builder', 'builder', 'acme/shop', 'refs/heads/formica/issue-1', now() + interval '1 hour')`);
      await expect(builder.query(`INSERT INTO ${production}.grants (session_id, role, repo, ref_prefix, expires_at) VALUES ('pm', 'builder', 'acme/shop', 'refs/heads/formica/issue-2', now() + interval '1 hour')`)).rejects.toThrow(/row-level security/);
      await expect(builder.query(`INSERT INTO ${production}.grants (session_id, role, repo, ref_prefix, expires_at) VALUES ('builder', 'meta', 'acme/shop', 'refs/heads/formica/issue-2', now() + interval '1 hour')`)).rejects.toThrow(/row-level security/);
      expect((await builder.query(`UPDATE ${production}.grants SET revoked_at = now() WHERE session_id = 'builder'`)).rowCount).toBe(1);
      await expect(builder.query(`UPDATE ${production}.grants SET revoked_at = NULL WHERE session_id = 'builder'`)).rejects.toThrow(/row-level security/);
      await expect(builder.query(`UPDATE ${production}.grants SET ref_prefix = 'refs/heads/main'`)).rejects.toThrow(/permission denied/);
      await expect(builder.query(`DELETE FROM ${production}.revocations`)).rejects.toThrow(/permission denied/);
      await expect(builder.query(`SELECT * FROM ${production}.revocations`)).rejects.toThrow(/permission denied/);
    } finally {
      await builder.end();
    }
    {
      const reader = as("formica_app", app);
      await reader.connect();
      try {
        const forged = await reader.query<{ role: string }>(`SELECT role FROM ${production}.audit_log ORDER BY id DESC LIMIT 1`);
        expect(forged.rows[0]!.role).toBe("builder");
      } finally {
        await reader.end();
      }
    }
    // Outer の改善役は、本番の session の表を使えるが、本番の schema の設定の版の表は使わない。
    const outerAgain = as("formica_outer", "o");
    await outerAgain.connect();
    try {
      await outerAgain.query(`INSERT INTO ${production}.mailbox (id, session_id, message) VALUES ('o', 'pm', '{}')`);
      await expect(outerAgain.query(`SELECT * FROM ${production}.config_versions`)).rejects.toThrow(/permission denied/);
    } finally {
      await outerAgain.end();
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
    await runRolesSql({ app: "a", evaluation: "e" });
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
      // PostgresSessionDirectory.send と同じ文でも書ける。衝突の対象を書くと、読めない行への SELECT の決まりで断られる。
      await candidate.query(`INSERT INTO ${ours}.mailbox (id, session_id, message) VALUES ('ask-2', 'judge-1', '{}') ON CONFLICT DO NOTHING`);
      await expect(candidate.query(`INSERT INTO ${ours}.mailbox (id, session_id, message) VALUES ('ask-3', 'judge-1', '{}') ON CONFLICT (session_id, id) DO NOTHING`)).rejects.toThrow(/row-level security/);
      const scorer = as("formica_evaluation", "e");
      await scorer.connect();
      try {
        expect((await scorer.query(`SELECT id FROM ${ours}.mailbox WHERE session_id = 'judge-1' ORDER BY id`)).rows).toEqual([{ id: "ask" }, { id: "ask-2" }]);
      } finally {
        await scorer.end();
      }
      expect((await candidate.query(`SELECT id FROM ${ours}.mailbox WHERE session_id = 'judge-1'`)).rows).toEqual([]);
      await expect(candidate.query(`INSERT INTO ${ours}.leases (session_id, holder, token, expires_at) VALUES ('judge-1', 'x', 1, now())`)).rejects.toThrow(/row-level security/);
      await expect(candidate.query(`UPDATE ${ours}.sessions SET role = 'builder' WHERE session_id = 'judge-1'`)).rejects.toThrow(/permission denied/);
      await expect(candidate.query(`UPDATE ${ours}.sessions SET role = 'judge' WHERE session_id = 'builder-1'`)).rejects.toThrow(/permission denied/);
      await expect(candidate.query(`UPDATE ${ours}.sessions SET session_id = 'judge-9' WHERE session_id = 'builder-2'`)).rejects.toThrow(/permission denied/);
      // judge の session ができる前に、その lease を仕込んでおくこともできない。
      await expect(candidate.query(`INSERT INTO ${ours}.leases (session_id, holder, token, expires_at) VALUES ('judge-2', 'x', 1, now())`)).rejects.toThrow(/row-level security/);
      await candidate.query(`INSERT INTO ${ours}.leases (session_id, holder, token, expires_at) VALUES ('builder-1', 'x', 1, now())`);
      // 自分の session として lease を書いてから消し、同じ名前で judge の session を作り直すことはできない。
      await expect(candidate.query(`DELETE FROM ${ours}.sessions WHERE session_id = 'builder-1'`)).rejects.toThrow(/permission denied/);
      await candidate.query(`INSERT INTO ${ours}.sessions (session_id, role, status) VALUES ('builder-2', 'builder', 'open')`);
      await candidate.query(`INSERT INTO ${ours}.leases (session_id, holder, token, expires_at) VALUES ('builder-2', 'x', 1, now())`);
      await expect(candidate.query(`UPDATE ${ours}.sessions SET role = 'judge' WHERE session_id = 'builder-2'`)).rejects.toThrow(/permission denied/);
      // judge の document の版を、表の持ち主の名で動く関数を通しても消せない。関数は縛られた利用者の役割の session だけを消す。
      const owner = as("formica_evaluation", "e");
      await owner.connect();
      try {
        await owner.query(`INSERT INTO ${ours}.document_revisions (session_id, document_id, seq, kind, version, content) VALUES ('judge-1', 1, 1, 'base', 1, '{}')`);
      } finally {
        await owner.end();
      }
      await candidate.query(`SELECT ${ours}.delete_document_revisions('judge-1', ARRAY[1]::bigint[])`);
      const kept = as("formica_evaluation", "e");
      await kept.connect();
      try {
        expect((await kept.query(`SELECT count(*)::int AS n FROM ${ours}.document_revisions WHERE session_id = 'judge-1'`)).rows[0]).toEqual({ n: 1 });
      } finally {
        await kept.end();
      }
      await expect(candidate.query(`SELECT * FROM ${others}.mailbox`)).rejects.toThrow(/permission denied/);
      await expect(candidate.query(`CREATE SCHEMA formica_eval_planted`)).rejects.toThrow(/permission denied/);
      // PR を見つけて採点を頼む judge の役割の会話は、評価される側が動かすので、候補が lease を取って書ける。
      await candidate.query(`INSERT INTO ${ours}.sessions (session_id, role, status) VALUES ('judge', 'judge', 'open')`);
      await candidate.query(`INSERT INTO ${ours}.leases (session_id, holder, token, expires_at) VALUES ('judge', 'x', 1, now())`);
      await candidate.query(`INSERT INTO ${ours}.mailbox (id, session_id, message) VALUES ('notice', 'judge', '{}')`);
      expect((await candidate.query(`SELECT id FROM ${ours}.mailbox WHERE session_id = 'judge'`)).rows).toEqual([{ id: "notice" }]);
      await expect(candidate.query(`UPDATE ${ours}.sessions SET session_id = 'judge-3' WHERE session_id = 'judge'`)).rejects.toThrow(/permission denied/);
      // 見えない judge の session も、lease の無い読み取り専用なら空の session として開ける。費用を数えるだけで落ちない。
      const hidden = await PostgresStorage.open({ pool: candidate as never, schema: ours, sessionId: "judge-1" });
      expect(hidden.sessionId).toBe("judge-1");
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
