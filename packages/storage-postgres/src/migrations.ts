import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

/** 役割の Pod の数を決める関数。v10 で作った形で、v12 で止めた session を仕事に数えない形に置き換える。 */
const DESIRED_REPLICAS_V10 = `CREATE FUNCTION desired_replicas(p_role text, p_capacity integer, p_connections integer, p_sandboxes boolean) RETURNS integer
       LANGUAGE sql STABLE SET search_path FROM CURRENT AS $fn$
       WITH limits AS (SELECT rules FROM scaling_limits WHERE id),
       live AS (
         SELECT count(*)::integer AS pods FROM worker_status WHERE role = p_role AND updated_at > now() - interval '60 seconds'
       ),
       queued AS (
         SELECT count(*)::integer AS n FROM sessions s LEFT JOIN leases l ON l.session_id = s.session_id
         WHERE s.role = p_role AND s.status = 'open' AND (l.session_id IS NULL OR l.expires_at <= now())
           AND (s.active OR s.wake_at <= now() OR EXISTS (SELECT 1 FROM mailbox m WHERE m.session_id = s.session_id AND m.acked_at IS NULL))
       ),
       held AS (
         SELECT count(*)::integer AS n FROM sessions s JOIN leases l ON l.session_id = s.session_id
         WHERE s.role = p_role AND s.status = 'open' AND l.expires_at > now()
       ),
       demand AS (SELECT ceil((queued.n + held.n)::numeric / greatest(p_capacity, 1))::integer AS pods FROM queued, held),
       model AS (SELECT model FROM role_models WHERE role = p_role),
       tpm AS (
         SELECT
           (SELECT (l.rules -> 'models' -> m.model ->> 'tpm')::numeric * (l.rules ->> 'headroom')::numeric FROM limits l, model m) AS quota,
           (SELECT coalesce(sum(coalesce(c.used, c.reserved)), 0) FROM llm_calls c, model m WHERE c.model = m.model AND c.role <> p_role AND c.started_at > now() - interval '60 seconds') AS others,
           (SELECT coalesce(sum(coalesce(c.used, c.reserved)), 0) / 10.0 FROM llm_calls c WHERE c.role = p_role AND c.started_at > now() - interval '10 minutes') AS mine,
           (SELECT (l.rules ->> 'tpmPerSession')::numeric FROM limits l) AS per_session
       ),
       caps AS (
         SELECT
           CASE WHEN tpm.quota IS NULL THEN NULL ELSE
             floor((tpm.quota - tpm.others) / greatest(
               CASE WHEN tpm.mine > 0 AND live.pods > 0 THEN tpm.mine / live.pods ELSE coalesce(tpm.per_session, 1) * greatest(p_capacity, 1) END, 1))
           END AS by_tpm,
           (SELECT floor(((SELECT setting::numeric FROM pg_settings WHERE name = 'max_connections') * (l.rules ->> 'connectionShare')::numeric
                     - (SELECT count(*) FROM pg_stat_activity)) / greatest(p_connections, 1)) + live.pods FROM limits l) AS by_connections,
           CASE WHEN NOT p_sandboxes THEN NULL ELSE
             (SELECT floor(((l.rules ->> 'sandboxes')::numeric
                      - (SELECT coalesce(sum(w.sandboxes), 0) FROM worker_status w WHERE w.updated_at > now() - interval '60 seconds')) / greatest(p_capacity, 1)) + live.pods FROM limits l)
           END AS by_sandboxes
         FROM tpm, live
       )
       SELECT least(demand.pods, greatest(coalesce(least(caps.by_tpm, caps.by_connections, caps.by_sandboxes), demand.pods), live.pods))::integer
       FROM demand, caps, live
       $fn$`;

/** dispatcher が止めた session を、仕事に数えない desired_replicas。 */
const DESIRED_REPLICAS_V12 = DESIRED_REPLICAS_V10.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION").replace(
  "s.status = 'open' AND (l.session_id IS NULL OR l.expires_at <= now())\n           AND (s.active",
  "s.status = 'open' AND NOT s.parked AND (l.session_id IS NULL OR l.expires_at <= now())\n           AND (s.active",
);

/**
 * 役割どうしで分け合う上限を、役割をまたいで数える desired_replicas。KEDA は役割ごとに別々に聞くので、v12 までの形では、どの役割も
 * 同じ空きを自分のものとして数え、合わせると Aurora の接続と sandbox の上限を越えて Pod を増やせた。生きている Pod がまだ使って
 * いない分も取り置いていなかった。
 *
 * 一つの lock の下で順に答え、答えた数を scaling_grants に残す。sandbox は、ほかの役割が生きているか許された Pod の数に
 * Pod ごとの同時数を掛けた分を、まだ使っていなくても取り置く。接続は、ほかの役割が許されたのにまだ立ち上がっていない Pod の分を
 * 取り置く。生きている Pod の接続は pg_stat_activity に入っている。許された数は九十秒で古くなり、聞かれなくなった役割の取り置きは
 * 消える。
 */
const DESIRED_REPLICAS_V14 = `CREATE OR REPLACE FUNCTION desired_replicas(p_role text, p_capacity integer, p_connections integer, p_sandboxes boolean) RETURNS integer
       LANGUAGE plpgsql VOLATILE SET search_path FROM CURRENT AS $fn$
       DECLARE
         v_live integer; v_demand integer; v_tpm integer; v_conn integer; v_sbx integer; v_result integer;
       BEGIN
         PERFORM pg_advisory_xact_lock(hashtextextended('formica-scaling', 0));
         SELECT count(*)::integer INTO v_live FROM worker_status WHERE role = p_role AND updated_at > now() - interval '60 seconds';
         SELECT ceil((
           (SELECT count(*) FROM sessions s LEFT JOIN leases l ON l.session_id = s.session_id
             WHERE s.role = p_role AND s.status = 'open' AND NOT s.parked AND (l.session_id IS NULL OR l.expires_at <= now())
               AND (s.active OR s.wake_at <= now() OR EXISTS (SELECT 1 FROM mailbox m WHERE m.session_id = s.session_id AND m.acked_at IS NULL)))
           + (SELECT count(*) FROM sessions s JOIN leases l ON l.session_id = s.session_id WHERE s.role = p_role AND s.status = 'open' AND l.expires_at > now())
         )::numeric / greatest(p_capacity, 1))::integer INTO v_demand;
         WITH limits AS (SELECT rules FROM scaling_limits WHERE id),
         model AS (SELECT model FROM role_models WHERE role = p_role),
         tpm AS (
           SELECT
             (SELECT (l.rules -> 'models' -> m.model ->> 'tpm')::numeric * (l.rules ->> 'headroom')::numeric FROM limits l, model m) AS quota,
             (SELECT coalesce(sum(coalesce(c.used, c.reserved)), 0) FROM llm_calls c, model m WHERE c.model = m.model AND c.role <> p_role AND c.started_at > now() - interval '60 seconds') AS others,
             (SELECT coalesce(sum(coalesce(c.used, c.reserved)), 0) / 10.0 FROM llm_calls c WHERE c.role = p_role AND c.started_at > now() - interval '10 minutes') AS mine,
             (SELECT (l.rules ->> 'tpmPerSession')::numeric FROM limits l) AS per_session
         )
         SELECT CASE WHEN tpm.quota IS NULL THEN NULL ELSE
           floor((tpm.quota - tpm.others) / greatest(
             CASE WHEN tpm.mine > 0 AND v_live > 0 THEN tpm.mine / v_live ELSE coalesce(tpm.per_session, 1) * greatest(p_capacity, 1) END, 1))::integer END
         INTO v_tpm FROM tpm;
         WITH limits AS (SELECT rules FROM scaling_limits WHERE id),
         others AS (
           SELECT g.role, g.pods, g.capacity, g.connections, g.sandboxes,
             (SELECT count(*) FROM worker_status w WHERE w.role = g.role AND w.updated_at > now() - interval '60 seconds')::integer AS live
           FROM scaling_grants g WHERE g.role <> p_role AND g.at > now() - interval '90 seconds'
         ),
         live_others AS (
           SELECT w.role, count(*)::integer AS live, sum(w.sandboxes) AS used FROM worker_status w
           WHERE w.role <> p_role AND w.updated_at > now() - interval '60 seconds' GROUP BY w.role
         )
         SELECT
           (SELECT floor(((SELECT setting::numeric FROM pg_settings WHERE name = 'max_connections') * (l.rules ->> 'connectionShare')::numeric
                     - (SELECT count(*) FROM pg_stat_activity)
                     - (SELECT coalesce(sum(greatest(o.pods - o.live, 0) * o.connections), 0) FROM others o)) / greatest(p_connections, 1)) + v_live FROM limits l)::integer,
           CASE WHEN NOT p_sandboxes THEN NULL ELSE
             (SELECT floor(((l.rules ->> 'sandboxes')::numeric
                      - (SELECT coalesce(sum(greatest(
                           CASE WHEN coalesce(o.sandboxes, false) THEN greatest(o.pods, coalesce(lo.live, 0)) * o.capacity ELSE 0 END, coalesce(lo.used, 0))), 0)
                         FROM others o FULL JOIN live_others lo ON lo.role = o.role)) / greatest(p_capacity, 1)) FROM limits l)::integer
           END
         INTO v_conn, v_sbx;
         v_result := least(v_demand, greatest(coalesce(least(v_tpm, v_conn, v_sbx), v_demand), v_live));
         INSERT INTO scaling_grants (role, pods, capacity, connections, sandboxes, at) VALUES (p_role, v_result, p_capacity, p_connections, p_sandboxes, clock_timestamp())
           ON CONFLICT (role) DO UPDATE SET pods = EXCLUDED.pods, capacity = EXCLUDED.capacity, connections = EXCLUDED.connections, sandboxes = EXCLUDED.sandboxes, at = EXCLUDED.at;
         RETURN v_result;
       END
       $fn$`;

/**
 * 順に答える lock を、advisory lock から scaling_grants の表の lock に替えた desired_replicas。advisory lock の鍵はコードに書いた値で、
 * database のどの利用者でも取って持ち続けられ、KEDA の問い合わせを止められた。scaling_grants には builder と評価の候補の利用者は
 * 触れないので、この lock を持てるのは formica_app と、表を分け合う Outer の改善役だけになる。
 */
const DESIRED_REPLICAS_V15 = DESIRED_REPLICAS_V14.replace(
  "PERFORM pg_advisory_xact_lock(hashtextextended('formica-scaling', 0));",
  "LOCK TABLE scaling_grants IN SHARE ROW EXCLUSIVE MODE;",
);

/**
 * builder と、ほかの役割で、TPM と sandbox の上限を分けて数える desired_replicas。builder の利用者は builder の名の行なら自由に
 * 書けるので、偽の呼び出しや sandbox の行を足すと、役割をまたいで数える上限からほかの役割の分を奪えた。固定層の builderShare で
 * 上限を分け、それぞれ同じ側の役割の行だけを数える。builder が何を書いても、ほかの役割の分は減らない。
 */
const SHARE_OF = "(CASE WHEN p_role = 'builder' THEN coalesce((l.rules ->> 'builderShare')::numeric, 0.5) ELSE 1 - coalesce((l.rules ->> 'builderShare')::numeric, 0.5) END)";
const DESIRED_REPLICAS_V16 = [
  ["(SELECT (l.rules -> 'models' -> m.model ->> 'tpm')::numeric * (l.rules ->> 'headroom')::numeric FROM limits l, model m) AS quota,", `(SELECT (l.rules -> 'models' -> m.model ->> 'tpm')::numeric * (l.rules ->> 'headroom')::numeric * ${SHARE_OF} FROM limits l, model m) AS quota,`],
  ["WHERE c.model = m.model AND c.role <> p_role AND c.started_at > now() - interval '60 seconds') AS others,", "WHERE c.model = m.model AND c.role <> p_role AND (c.role = 'builder') = (p_role = 'builder') AND c.started_at > now() - interval '60 seconds') AS others,"],
  ["FROM scaling_grants g WHERE g.role <> p_role AND g.at > now() - interval '90 seconds'", "FROM scaling_grants g WHERE g.role <> p_role AND (g.role = 'builder') = (p_role = 'builder') AND g.at > now() - interval '90 seconds'"],
  ["WHERE w.role <> p_role AND w.updated_at > now() - interval '60 seconds' GROUP BY w.role", "WHERE w.role <> p_role AND (w.role = 'builder') = (p_role = 'builder') AND w.updated_at > now() - interval '60 seconds' GROUP BY w.role"],
  ["(SELECT floor(((l.rules ->> 'sandboxes')::numeric\n", `(SELECT floor(((l.rules ->> 'sandboxes')::numeric * ${SHARE_OF}\n`],
].reduce((sql, [from, to]) => {
  if (!sql.includes(from!)) throw new Error(`DESIRED_REPLICAS_V16 could not find ${from}`);
  return sql.replace(from!, to!);
}, DESIRED_REPLICAS_V15);

/**
 * Aurora の接続の取り置きは、builder の側とほかの役割の側をまたいで数える desired_replicas。v16 は sandbox を同じ側に絞るために、
 * ほかの役割に許した Pod の取り置きを同じ側に絞ったので、接続の取り置きまで側ごとになり、合わせると固定層が formica に回した
 * max_connections の割合を越えて Pod を許せた。scaling_grants は builder の利用者が書けない表なので、接続の取り置きを側をまたいで
 * 数えても、builder が偽の行で上限を奪うことはできない。sandbox の取り置きだけを同じ側に絞る。
 */
const DESIRED_REPLICAS_V17 = [
  ["FROM scaling_grants g WHERE g.role <> p_role AND (g.role = 'builder') = (p_role = 'builder') AND g.at > now() - interval '90 seconds'", "FROM scaling_grants g WHERE g.role <> p_role AND g.at > now() - interval '90 seconds'"],
  ["FROM others o FULL JOIN live_others lo ON lo.role = o.role)", "FROM others o FULL JOIN live_others lo ON lo.role = o.role WHERE (coalesce(o.role, lo.role) = 'builder') = (p_role = 'builder'))"],
].reduce((sql, [from, to]) => {
  if (!sql.includes(from!)) throw new Error(`DESIRED_REPLICAS_V17 could not find ${from}`);
  return sql.replace(from!, to!);
}, DESIRED_REPLICAS_V16);

/**
 * 生きている Pod の数を、前に許した Pod の数までに抑える desired_replicas。builder の利用者は builder の名の worker_status の行を
 * いくつでも足せるので、行を数えただけの数を下限にすると、TPM、接続、sandbox のどの上限も下から押し上げられた。Pod は KEDA が
 * 許された数までしか作らないので、本物の Pod は前に許した数を越えない。scaling_grants は builder の利用者が書けない表なので、
 * 偽の行を足しても下限は上がらない。前に許した記録がまだ無い初めての問い合わせだけは、行の数をそのまま使う。
 */
const DESIRED_REPLICAS_V20 = [
  [
    "SELECT count(*)::integer INTO v_live FROM worker_status WHERE role = p_role AND updated_at > now() - interval '60 seconds';",
    "SELECT least(count(*)::integer, coalesce((SELECT g.pods FROM scaling_grants g WHERE g.role = p_role), count(*)::integer)) INTO v_live FROM worker_status WHERE role = p_role AND updated_at > now() - interval '60 seconds';",
  ],
].reduce((sql, [from, to]) => {
  if (!sql.includes(from!)) throw new Error(`DESIRED_REPLICAS_V20 could not find ${from}`);
  return sql.replace(from!, to!);
}, DESIRED_REPLICAS_V17);

/**
 * session を動かしている Pod の数を、仕事の数の下限に入れる desired_replicas。仕事の数を Pod の同時数で割るだけでは、同時数が 8 の
 * 役割の四つの Pod が一つずつ session を動かしているとき 1 になり、三つの Pod の作業を縮めて打ち切った。orchestration.md の、
 * 動いている session を持つ Pod は減らさないという決まりに合わせ、生きた lease を持つ holder の数より少なくしない。
 */
const DESIRED_REPLICAS_V21 = [
  [
    ")::numeric / greatest(p_capacity, 1))::integer INTO v_demand;",
    ")::numeric / greatest(p_capacity, 1))::integer INTO v_demand;\n         SELECT greatest(v_demand, (SELECT count(DISTINCT l.holder)::integer FROM sessions s JOIN leases l ON l.session_id = s.session_id\n           WHERE s.role = p_role AND s.status = 'open' AND l.expires_at > now())) INTO v_demand;",
  ],
].reduce((sql, [from, to]) => {
  if (!sql.includes(from!)) throw new Error(`DESIRED_REPLICAS_V21 could not find ${from}`);
  return sql.replace(from!, to!);
}, DESIRED_REPLICAS_V20);

/**
 * 監査の記録の一行を、鎖の hash にかける文字列にする。jsonb の文字列は鍵の順が決まっているので、同じ行はいつも同じ文字列になる。
 * 確かめる側も同じ式で行から作り直し、どれか一つの列が書き換わっていれば hash が合わなくなる。
 */
export const AUDIT_CANONICAL = `jsonb_build_array(id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), session_id, role, kind, subject, detail, policy_version)::text`;

/** 鎖の最初の行の前の hash。 */
export const AUDIT_GENESIS = "0".repeat(64);

/**
 * 監査の記録と、push の許しと、取り消しの表。記録は足すことしかできない。UPDATE と DELETE と TRUNCATE は trigger が断り、表の
 * 持ち主の formica_app からも権限を外す。行の id と時刻と前の hash は、書き手が何を渡しても trigger が決め直し、一つの行の
 * 頭の表を FOR UPDATE で取って順に並べる。頭の表には誰も触れず、trigger だけが持ち主の名で書く。advisory lock にしないのは、
 * 鍵がコードに書いた値で、builder の利用者でも取って持ち続けられ、ほかの役割の記録を止められるため。縛られた利用者の行は、
 * 役割をその利用者の役割に書き換える。builder の process が judge の名で記録を残せないようにする。
 */
const AUDIT_V22 = [
  `CREATE TABLE audit_head (id boolean PRIMARY KEY DEFAULT true CHECK (id), seq bigint NOT NULL, hash text NOT NULL)`,
  `INSERT INTO audit_head (id, seq, hash) VALUES (true, 0, '${AUDIT_GENESIS}')`,
  `CREATE TABLE audit_log (
    id bigint PRIMARY KEY,
    at timestamptz NOT NULL,
    session_id text,
    role text NOT NULL,
    kind text NOT NULL,
    subject text NOT NULL DEFAULT '',
    detail jsonb NOT NULL DEFAULT '{}'::jsonb,
    policy_version text,
    prev_hash text NOT NULL,
    hash text NOT NULL
  )`,
  `CREATE INDEX audit_log_by_session ON audit_log (session_id, id)`,
  `CREATE INDEX audit_log_by_kind ON audit_log (kind, id)`,
  `CREATE FUNCTION audit_chain() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path FROM CURRENT AS $fn$
   DECLARE
     v_seq bigint; v_prev text; v_role text; v_canonical text;
   BEGIN
     SELECT seq, hash INTO v_seq, v_prev FROM audit_head WHERE id FOR UPDATE;
     SELECT c.role INTO v_role FROM confined_users c WHERE c.usename = session_user;
     IF v_role IS NOT NULL THEN NEW.role := v_role; END IF;
     NEW.id := v_seq + 1;
     NEW.at := clock_timestamp();
     NEW.prev_hash := v_prev;
     NEW.subject := coalesce(NEW.subject, '');
     NEW.detail := coalesce(NEW.detail, '{}'::jsonb);
     v_canonical := jsonb_build_array(NEW.id, to_char(NEW.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), NEW.session_id, NEW.role, NEW.kind, NEW.subject, NEW.detail, NEW.policy_version)::text;
     NEW.hash := encode(sha256(convert_to(v_prev || v_canonical, 'UTF8')), 'hex');
     UPDATE audit_head SET seq = NEW.id, hash = NEW.hash WHERE id;
     RETURN NEW;
   END
   $fn$`,
  `CREATE TRIGGER audit_log_chained BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_chain()`,
  `CREATE FUNCTION audit_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
   BEGIN
     RAISE EXCEPTION 'audit_log is append-only; % is refused', TG_OP;
   END
   $fn$`,
  `CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_append_only()`,
  `CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_append_only()`,
  `REVOKE ALL ON audit_head FROM PUBLIC`,
  `REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM PUBLIC`,
  `REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM CURRENT_USER`,
  // 作業に結び付けた push の許し。builder は Issue を持ったときに足し、手放したときに revoked_at を書く。認証の proxy は、
  // 生きている許しのある ref にだけ push を通す。
  `CREATE TABLE grants (
    id bigserial PRIMARY KEY,
    session_id text NOT NULL,
    role text NOT NULL,
    repo text NOT NULL,
    ref_prefix text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz
  )`,
  `CREATE INDEX grants_live ON grants (role, repo) WHERE revoked_at IS NULL`,
  `CREATE INDEX grants_by_session ON grants (session_id)`,
  // 人が取り消した session と役割。認証の proxy は取り消された呼び手の要求を断る。
  `CREATE TABLE revocations (
    id bigserial PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('session', 'role')),
    subject text NOT NULL,
    reason text NOT NULL,
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    lifted_at timestamptz
  )`,
  // session がどの固定層の版の下で開かれたか。開くたびに書き直す。
  `ALTER TABLE sessions ADD COLUMN policy_version text`,
  // LLM の呼び出しがどの session のものか。
  `ALTER TABLE llm_calls ADD COLUMN session_id text`,
];

/**
 * formica の schema の履歴。一度入れた版は書き換えず、変えるときは版を足す。
 * どの表も session_id を先頭の列に持ち、一つの database に多くの session を置く。
 * session ごとに schema を分けないのは、task ごとに session ができるので schema が際限なく増えるため。
 */
export const MIGRATIONS: readonly { readonly version: number; readonly statements: readonly string[] }[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE sessions (
        session_id text PRIMARY KEY,
        role text NOT NULL,
        owner jsonb,
        status text NOT NULL CHECK (status IN ('open', 'closed')),
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX sessions_by_role ON sessions (role, status, session_id)`,
      `CREATE TABLE leases (
        session_id text PRIMARY KEY,
        holder text NOT NULL,
        token bigint NOT NULL,
        expires_at timestamptz NOT NULL
      )`,
      `CREATE TABLE metadata (
        session_id text PRIMARY KEY,
        next_id bigint NOT NULL,
        next_seq bigint NOT NULL
      )`,
      `CREATE TABLE record_ids (
        session_id text NOT NULL,
        id bigint NOT NULL,
        record_type text NOT NULL CHECK (record_type IN ('conversation', 'entry', 'task', 'submission', 'document')),
        PRIMARY KEY (session_id, id)
      )`,
      `CREATE TABLE conversations (
        session_id text NOT NULL,
        id bigint NOT NULL,
        owner_conversation_id bigint,
        owner_task_id bigint,
        record text NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,
      `CREATE INDEX conversations_by_owner_conversation ON conversations (session_id, owner_conversation_id, id)`,
      `CREATE INDEX conversations_by_owner_task ON conversations (session_id, owner_task_id, id)`,
      `CREATE TABLE entries (
        session_id text NOT NULL,
        id bigint NOT NULL,
        conversation_id bigint NOT NULL,
        head bigint,
        commit_seq bigint NOT NULL,
        record text NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,
      `CREATE INDEX entries_by_conversation ON entries (session_id, conversation_id, id DESC)`,
      `CREATE INDEX entry_heads_by_conversation ON entries (session_id, conversation_id, id DESC) WHERE head IS NOT NULL`,
      `CREATE TABLE tasks (
        session_id text NOT NULL,
        id bigint NOT NULL,
        conversation_id bigint NOT NULL,
        kind text NOT NULL,
        status text NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')),
        abort_requested boolean NOT NULL,
        background boolean NOT NULL,
        record text NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,
      `CREATE INDEX tasks_by_status ON tasks (session_id, status, id)`,
      `CREATE INDEX tasks_by_conversation ON tasks (session_id, conversation_id, id)`,
      `CREATE INDEX tasks_by_kind ON tasks (session_id, kind, id)`,
      `CREATE INDEX tasks_by_abort_requested ON tasks (session_id, abort_requested, id)`,
      `CREATE INDEX tasks_by_background ON tasks (session_id, background, id)`,
      `CREATE TABLE submissions (
        session_id text NOT NULL,
        id bigint NOT NULL,
        conversation_id bigint NOT NULL,
        request_id text,
        status text NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
        record text NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,
      `CREATE INDEX submissions_by_request ON submissions (session_id, conversation_id, request_id)`,
      `CREATE INDEX submissions_by_conversation ON submissions (session_id, conversation_id, id)`,
      `CREATE INDEX submissions_by_status ON submissions (session_id, status, id)`,
      `CREATE TABLE documents (
        session_id text NOT NULL,
        id bigint NOT NULL,
        kind text NOT NULL,
        family smallint NOT NULL CHECK (family IN (0, 1)),
        key_value text NOT NULL,
        scope_kind text NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')),
        owner_id bigint NOT NULL,
        created_at bigint NOT NULL,
        retired_at bigint,
        record text NOT NULL,
        PRIMARY KEY (session_id, id)
      )`,
      `CREATE INDEX documents_by_address ON documents
        (session_id, kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at)`,
      `CREATE INDEX documents_by_scope ON documents (session_id, scope_kind, owner_id, id)`,
      `CREATE INDEX documents_by_scope_kind ON documents (session_id, scope_kind, owner_id, kind, id)`,
      `CREATE TABLE document_revisions (
        session_id text NOT NULL,
        document_id bigint NOT NULL,
        seq bigint NOT NULL,
        kind text NOT NULL CHECK (kind IN ('base', 'delta')),
        version integer NOT NULL,
        content text NOT NULL,
        PRIMARY KEY (session_id, document_id, seq)
      )`,
      `CREATE INDEX document_revisions_by_kind ON document_revisions (session_id, document_id, kind, seq DESC)`,
    ],
  },
  {
    // session を眠らせて Pod を手放すための列と、session の間の mailbox。
    version: 2,
    statements: [
      `ALTER TABLE sessions ADD COLUMN active boolean NOT NULL DEFAULT true`,
      `ALTER TABLE sessions ADD COLUMN wake_at timestamptz`,
      `CREATE INDEX sessions_due ON sessions (role, status, active, wake_at)`,
      `CREATE TABLE mailbox (
        id text PRIMARY KEY,
        session_id text NOT NULL,
        message text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        acked_at timestamptz
      )`,
      `CREATE INDEX mailbox_pending ON mailbox (session_id, created_at) WHERE acked_at IS NULL`,
    ],
  },
  {
    // リポジトリごとの memory。task ごとの session は使い捨てなので、次の task に残すものは session の外に置く。
    version: 3,
    statements: [
      `CREATE TABLE memories (
        id bigserial PRIMARY KEY,
        repo text NOT NULL,
        note text NOT NULL,
        source_session text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
      `CREATE INDEX memories_by_repo ON memories (repo, id DESC)`,
    ],
  },
  {
    // 取り込んだイベントの索引、Outer Loop が読む反応、外の出来事を待つ task の対応。
    version: 4,
    statements: [
      `CREATE TABLE events (id text PRIMARY KEY, event text NOT NULL, occurred_at timestamptz NOT NULL)`,
      `CREATE TABLE reactions (event_id text PRIMARY KEY, event text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp())`,
      `CREATE INDEX reactions_by_time ON reactions (recorded_at, event_id)`,
      `CREATE TABLE correlations (
        key text PRIMARY KEY,
        session_id text NOT NULL,
        task_id bigint NOT NULL,
        signal_key text NOT NULL
      )`,
    ],
  },
  {
    // Outer Loop が書き換える planner と builder の prompt、skill、tool の設定。データなので版で持ち、戻すときは前の版に切り替える。
    version: 5,
    statements: [
      `CREATE TABLE config_versions (
        role text NOT NULL,
        version integer NOT NULL,
        data text NOT NULL,
        author text NOT NULL,
        reason text NOT NULL,
        active boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (role, version)
      )`,
      `CREATE UNIQUE INDEX config_versions_one_active ON config_versions (role) WHERE active`,
    ],
  },
  {
    // 何度試しても処理できない mailbox の指示を、後ろの指示を塞がないよう dead letter に移すための列。
    version: 6,
    statements: [
      `ALTER TABLE mailbox ADD COLUMN attempts integer NOT NULL DEFAULT 0`,
      `ALTER TABLE mailbox ADD COLUMN dead_at timestamptz`,
      `ALTER TABLE mailbox ADD COLUMN last_error text`,
    ],
  },
  {
    // 設定の版を足せるのは planner と builder だけ。TypeScript の確かめを通らない書き込みも、表の制約で拒む。
    version: 7,
    statements: [`ALTER TABLE config_versions ADD CONSTRAINT config_versions_writable_roles CHECK (role IN ('planner', 'builder'))`],
  },
  {
    // 権限と行の決まりを入れ終えた形の記録。Pod が起動するたびに policy を作り直すと、表に ACCESS EXCLUSIVE の lock を取り、
    // 動いている session の書き込みを止めるので、形が変わったときだけ入れ直す。
    version: 8,
    statements: [`CREATE TABLE grants_applied (fingerprint text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`],
  },
  {
    // 整理で退かせた覚え書き。消さずに残し、recall に出さない。
    version: 9,
    statements: [`ALTER TABLE memories ADD COLUMN retired_at timestamptz`],
  },
  {
    // スケールの指標。worker が heartbeat で自分の負荷を書き、LLM の呼び出しを記録し、固定層の上限を置く。KEDA は
    // desired_replicas で役割ごとの Pod の数を読む。
    version: 10,
    statements: [
      `CREATE TABLE worker_status (
        holder text PRIMARY KEY,
        role text NOT NULL,
        model text,
        capacity integer NOT NULL,
        running integer NOT NULL,
        sandboxes integer NOT NULL,
        tools integer NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`,
      `CREATE INDEX worker_status_by_role ON worker_status (role, updated_at)`,
      // 役割が最後に使ったモデル。Pod が 0 の役割の上限も計算できるよう、worker が起動したときに書く。
      `CREATE TABLE role_models (role text PRIMARY KEY, model text NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp())`,
      `CREATE TABLE llm_calls (
        id bigserial PRIMARY KEY,
        model text NOT NULL,
        role text NOT NULL,
        holder text NOT NULL,
        started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        finished_at timestamptz,
        reserved integer NOT NULL,
        used integer
      )`,
      `CREATE INDEX llm_calls_by_model ON llm_calls (model, started_at)`,
      `CREATE INDEX llm_calls_by_role ON llm_calls (role, started_at)`,
      `CREATE TABLE scaling_limits (id boolean PRIMARY KEY DEFAULT true CHECK (id), rules jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp())`,
      // 役割の Pod の数。仕事のある session と動いている session を Pod の同時数で割った数を、Bedrock の TPM、Aurora の接続、
      // sandbox の数で増やしすぎないよう抑える。上限は増やすときだけに効き、動いている Pod を上限のために減らすことはしない。
      DESIRED_REPLICAS_V10,
    ],
  },
  {
    // mailbox の id を宛先の session ごとに数える。id が表全体で一つだと、自分の session にしか書けない役割でも、ほかの役割に
    // 届くはずの id を先に自分の session で取り、その指示を届かなくできた。期限と定期実行の知らせの id は名前と時刻から読める。
    version: 11,
    statements: [`ALTER TABLE mailbox DROP CONSTRAINT mailbox_pkey`, `ALTER TABLE mailbox ADD PRIMARY KEY (session_id, id)`],
  },
  {
    // dispatcher が始め直さない session の印。運用者が止めた session と落ちた session は、仕事が残っていても workflow が
    // 動かさないので、KEDA の仕事にも dispatcher の知らせの先にも数えない。Temporal に動く workflow が戻れば外す。
    version: 12,
    statements: [`ALTER TABLE sessions ADD COLUMN parked boolean NOT NULL DEFAULT false`, DESIRED_REPLICAS_V12],
  },
  {
    // スケールの指標の時刻を、書いた時より先にさせず、数を決めた上限までに抑える。役割の利用者は自分の役割の行を書けるが、
    // desired_replicas と LLM の呼び出しの窓はすべての役割の行を足す。先の時刻の行は窓から消えず、大きな数の行はほかの役割
    // の呼び出しと Pod の数を、書いたコードを戻したあとも抑え続ける。抑えれば、どの行も一分ほどで窓から外れる。
    version: 13,
    statements: [
      `CREATE FUNCTION clamp_scaling_row() RETURNS trigger LANGUAGE plpgsql AS $fn$
       BEGIN
         IF TG_TABLE_NAME = 'llm_calls' THEN
           NEW.started_at := least(NEW.started_at, clock_timestamp());
           NEW.reserved := least(greatest(NEW.reserved, 0), 1000000);
           IF NEW.used IS NOT NULL THEN NEW.used := least(greatest(NEW.used, 0), 1000000); END IF;
         ELSE
           NEW.updated_at := least(NEW.updated_at, clock_timestamp());
           NEW.sandboxes := least(greatest(NEW.sandboxes, 0), 1000);
           NEW.running := least(greatest(NEW.running, 0), 1000);
         END IF;
         RETURN NEW;
       END
       $fn$`,
      `CREATE TRIGGER llm_calls_clamped BEFORE INSERT OR UPDATE ON llm_calls FOR EACH ROW EXECUTE FUNCTION clamp_scaling_row()`,
      `CREATE TRIGGER worker_status_clamped BEFORE INSERT OR UPDATE ON worker_status FOR EACH ROW EXECUTE FUNCTION clamp_scaling_row()`,
    ],
  },
  {
    // 役割どうしで分け合う上限を、役割をまたいで数える。desired_replicas が答えた数を役割ごとに残し、ほかの役割の取り置きを引く。
    version: 14,
    statements: [
      `CREATE TABLE scaling_grants (
        role text PRIMARY KEY,
        pods integer NOT NULL,
        capacity integer NOT NULL,
        connections integer NOT NULL,
        sandboxes boolean NOT NULL,
        at timestamptz NOT NULL
      )`,
      `DROP FUNCTION desired_replicas(text, integer, integer, boolean)`,
      DESIRED_REPLICAS_V14.replace("CREATE OR REPLACE FUNCTION", "CREATE FUNCTION"),
    ],
  },
  {
    // 順に答える lock を、誰でも取れる advisory lock から、builder と評価の候補が触れない scaling_grants の表の lock に替える。
    version: 15,
    statements: [DESIRED_REPLICAS_V15],
  },
  {
    // builder とほかの役割で、TPM と sandbox の上限を分けて数える。builder の偽の行が、ほかの役割の上限を減らさない。
    version: 16,
    statements: [DESIRED_REPLICAS_V16],
  },
  {
    // 接続の取り置きは側をまたいで数え、sandbox の取り置きだけを同じ側に絞る。
    version: 17,
    statements: [DESIRED_REPLICAS_V17],
  },
  {
    // 縛られた利用者から表の単位の UPDATE と DELETE を外すための用意。PostgreSQL の LOCK TABLE は行の決まりを見ず、表の単位の
    // UPDATE か DELETE があれば、すべての役割の行を含む表に ACCESS EXCLUSIVE を掛けられる。縛られた利用者が消す要る行は、表の
    // 持ち主の名で動き、その利用者の役割の session の行だけを消す関数で消させる。
    version: 18,
    statements: [
      `CREATE TABLE confined_users (usename text PRIMARY KEY, role text NOT NULL)`,
      `CREATE FUNCTION delete_document_revisions(p_session text, p_ids bigint[]) RETURNS void
         LANGUAGE sql SECURITY DEFINER SET search_path FROM CURRENT AS $fn$
         DELETE FROM document_revisions WHERE session_id = p_session AND document_id = ANY(p_ids)
           AND (NOT EXISTS (SELECT 1 FROM confined_users c WHERE c.usename = session_user)
             OR EXISTS (SELECT 1 FROM sessions s JOIN confined_users c ON c.role = s.role AND c.usename = session_user WHERE s.session_id = p_session))
       $fn$`,
    ],
  },
  {
    // delete_document_revisions は、confined_users にある縛られた利用者の役割の session だけを消す。前の形は confined_users に無い
    // 利用者を素通りにしたので、評価の schema では Meta の候補の利用者が、持ち主の名で judge と QA の作業の session の版を消せた。
    // 縛られていない利用者は表から直接消し、行の決まりに従う。
    version: 19,
    statements: [
      `CREATE OR REPLACE FUNCTION delete_document_revisions(p_session text, p_ids bigint[]) RETURNS void
         LANGUAGE sql SECURITY DEFINER SET search_path FROM CURRENT AS $fn$
         DELETE FROM document_revisions WHERE session_id = p_session AND document_id = ANY(p_ids)
           AND EXISTS (SELECT 1 FROM sessions s JOIN confined_users c ON c.role = s.role AND c.usename = session_user WHERE s.session_id = p_session)
       $fn$`,
    ],
  },
  {
    // 生きている Pod の数を前に許した数までに抑え、builder の偽の worker_status の行で上限を下から押し上げさせない。
    version: 20,
    statements: [DESIRED_REPLICAS_V20],
  },
  {
    // session を動かしている Pod の数より少なくしない。同時数が 2 以上の役割で、動いている Pod の作業を縮めて打ち切らない。
    version: 21,
    statements: [DESIRED_REPLICAS_V21],
  },
  {
    // 境界の記録と、作業に結び付けた push の許しと、取り消し。どの書き込みがどの session からどの固定層の版の下で出たかを、
    // あとで人が辿れるようにする。
    version: 22,
    statements: AUDIT_V22,
  },
  {
    // secretary の OptChat の記憶。発言の記録、要約の木、見え方、画像を、話す人の session ごとに持つ。本文は JSON の文字列で
    // 置き、対になっていない surrogate も崩さない。同じ番号の発言は二度書けず、最後に読んだ store だけが書ける。
    version: 23,
    statements: [
      `CREATE TABLE secretary_log (session_id text NOT NULL, i integer NOT NULL CHECK (i >= 0), meta text NOT NULL, text text NOT NULL, at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (session_id, i))`,
      `CREATE TABLE secretary_tree (session_id text NOT NULL, l integer NOT NULL, i integer NOT NULL, size integer NOT NULL, text text NOT NULL, PRIMARY KEY (session_id, l, i))`,
      `CREATE TABLE secretary_view (session_id text PRIMARY KEY, json text NOT NULL)`,
      `CREATE TABLE secretary_images (session_id text NOT NULL, name text NOT NULL, mime text NOT NULL, data bytea NOT NULL, PRIMARY KEY (session_id, name))`,
    ],
  },
  {
    // secretary が formica に送る前の頼み。ask_formica が置いて確かめの code を返し、話す人が入口に yes <code> と打ったときだけ
    // 入口が triage に送る。sent は送ったイベントの ID で、送った数を人ごとに数える。
    version: 24,
    statements: [
      `CREATE TABLE secretary_pending (session_id text NOT NULL, code text NOT NULL, repo text NOT NULL, request text NOT NULL, created timestamptz NOT NULL DEFAULT now(), sent text, sent_at timestamptz, PRIMARY KEY (session_id, code))`,
    ],
  },
];

/**
 * migration と権限の入れ直しを順に並べる lock を取る。表がすでにあれば、その表の lock を取る。advisory lock の鍵はコードに書いた
 * 値で、builder や評価の候補の利用者でも取って持ち続けられ、新しい Pod の migration を止められる。表の lock は、その表に書ける
 * 利用者しか取れない。表がまだ無い初めての起動だけ、advisory lock で並べる。
 */
async function lockFor(client: PoolClient, kind: "migrations" | "configs", schema: string): Promise<void> {
  // 表の形を変える文は、その表を読んでいる transaction が終わるまで待つ。縛られた利用者が transaction を開いたままにしても、
  // 新しい Pod が待ち続けずに落ちて試し直すよう、lock を待つのは一分までにする。
  await client.query("SET LOCAL lock_timeout = '60s'");
  const table = kind === "migrations" ? "schema_migrations" : "config_versions";
  const found = await client.query("SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2", [schema, table]);
  if ((found.rowCount ?? 0) > 0) await client.query(`LOCK TABLE ${quoteIdent(schema)}.${table} IN SHARE ROW EXCLUSIVE MODE`);
  else await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('formica-${kind}:' || $1, 0))`, [schema]);
}

/** 何台の Pod が同時に起動しても migration が一度だけ流れるよう、transaction の lock で順に並べる。 */
export async function migrate(client: PoolClient, schema: string): Promise<void> {
  await client.query("BEGIN");
  try {
    await lockFor(client, "migrations", schema);
    // schema を作る権限の無い利用者でも、作り終えた schema の上では動けるよう、在るときは作ろうとしない。
    const exists = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
    if ((exists.rowCount ?? 0) === 0) await client.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
    await client.query(`SET LOCAL search_path TO ${quoteIdent(schema)}`);
    const table = await client.query("SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'schema_migrations'", [schema]);
    if ((table.rowCount ?? 0) === 0) await client.query("CREATE TABLE schema_migrations (version integer PRIMARY KEY)");
    const applied = await client.query<{ version: number }>("SELECT version FROM schema_migrations");
    const done = new Set(applied.rows.map((row) => row.version));
    for (const migration of MIGRATIONS) {
      if (done.has(migration.version)) continue;
      for (const statement of migration.statements) await client.query(statement);
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [migration.version]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/** 列の名前を識別子として引用する。information_schema から読んだ名前だけを渡す。 */
function quoteColumn(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** schema の名前は設定から来るので、SQL に埋め込む前に識別子として引用する。 */
export function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error(`Invalid PostgreSQL schema name: ${name}`);
  return `"${name}"`;
}

/**
 * 評価の一回の schema を、まだ無いことを確かめてから作る。既にあれば、だれかが中身を仕込んだかもしれないので投げる。
 * 採点する側だけがこれを呼び、流す側は waitForSchema で出来上がるのを待つ。
 */
export async function createSchemaExclusively(client: PoolClient, schema: string): Promise<void> {
  await client.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
  await migrate(client, schema);
}

/** schema が作られるのを待つ。決まった時間を過ぎたら投げる。 */
export async function waitForSchema(client: PoolClient, schema: string, timeoutMs = 30 * 60 * 1000, pollMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const found = await client.query("SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'schema_migrations'", [schema]);
    if ((found.rowCount ?? 0) > 0) return;
    if (Date.now() > deadline) throw new Error(`the schema ${schema} was not created in time`);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** session ごとの記録を持つ表。採点する Job の judge と QA の行を、候補の利用者から隠す。 */
const SESSION_TABLES = ["leases", "metadata", "record_ids", "conversations", "entries", "tasks", "submissions", "documents", "document_revisions", "correlations"] as const;

/** Meta の候補の利用者に、この一回の schema の表だけを使わせる。schema を作ることも、ほかの schema に触れることもできない。 */
export async function grantCandidate(client: PoolClient, schema: string, user = "formica_candidate"): Promise<void> {
  const name = quoteIdent(schema);
  const who = quoteIdent(user);
  // 許しは一度に入れる。表だけが先に見えると、流す側が sequence を使えない間に動き出してしまう。
  await client.query("BEGIN");
  try {
    await client.query(`GRANT USAGE ON SCHEMA ${name} TO ${who}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${name} TO ${who}`);
    // session と mailbox の行で書き換えてよいのは、眠りと閉じたかどうかと、受け取りの記録の列だけ。名前を書き換えられると、
    // これから作られる judge の session の名前を先に名乗れる。
    await client.query(`REVOKE UPDATE, DELETE ON ${name}.sessions, ${name}.mailbox FROM ${who}`);
    await client.query(`GRANT UPDATE (active, wake_at, status, policy_version) ON ${name}.sessions TO ${who}`);
    await client.query(`GRANT UPDATE (attempts, last_error, dead_at, acked_at) ON ${name}.mailbox TO ${who}`);
    await client.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA ${name} TO ${who}`);
    // 監査の記録は評価の schema でも足すことしかさせない。
    await client.query(`REVOKE ALL ON ${name}.audit_head FROM ${who}`);
    await client.query(`REVOKE UPDATE, DELETE, TRUNCATE ON ${name}.audit_log FROM ${who}`);
    // 採点する Job の judge と QA の作業の session も同じ schema で動き、その会話には holdout の scenario が入る。候補の利用者には、
    // judge と QA の作業の session の行を読ませも書かせもしない。依頼を送るための mailbox への追加と session を作ることだけは許す。
    // PR と Issue を見つけて作業を頼む judge と QA の役割の会話は、評価される側の process が動かすので、候補の利用者が使える。
    // 役割の会話に入るのは、scenario の文面を除いた作業の返事だけ。表の持ち主の採点する Job は、この決まりに縛られない。
    const desk = `s.role IN ('judge', 'qa') AND s.session_id <> s.role`;
    const scoring = (column: string) => `EXISTS (SELECT 1 FROM ${name}.sessions s WHERE s.session_id = ${column} AND ${desk})`;
    // 書けるのは、judge と QA の作業の session ではないと決まった session の行だけ。まだ無い session の行を書かせると、judge の
    // 作業の session ができる前に、その lease や会話を仕込める。
    const own = (column: string) => `EXISTS (SELECT 1 FROM ${name}.sessions s WHERE s.session_id = ${column} AND NOT (${desk}))`;
    for (const table of SESSION_TABLES) {
      await client.query(`ALTER TABLE ${name}.${table} ENABLE ROW LEVEL SECURITY`);
      await client.query(`CREATE POLICY candidate_outside_scoring ON ${name}.${table} TO ${who} USING (NOT ${scoring(`${table}.session_id`)}) WITH CHECK (${own(`${table}.session_id`)})`);
    }
    await client.query(`ALTER TABLE ${name}.mailbox ENABLE ROW LEVEL SECURITY`);
    await client.query(`CREATE POLICY candidate_reads_outside_scoring ON ${name}.mailbox FOR SELECT TO ${who} USING (NOT ${scoring("mailbox.session_id")})`);
    await client.query(`CREATE POLICY candidate_changes_outside_scoring ON ${name}.mailbox FOR UPDATE TO ${who} USING (NOT ${scoring("mailbox.session_id")}) WITH CHECK (NOT ${scoring("mailbox.session_id")})`);
    await client.query(`CREATE POLICY candidate_removes_outside_scoring ON ${name}.mailbox FOR DELETE TO ${who} USING (NOT ${scoring("mailbox.session_id")})`);
    await client.query(`CREATE POLICY candidate_sends ON ${name}.mailbox FOR INSERT TO ${who} WITH CHECK (true)`);
    await client.query(`ALTER TABLE ${name}.sessions ENABLE ROW LEVEL SECURITY`);
    await client.query(`CREATE POLICY candidate_sees_sessions ON ${name}.sessions FOR SELECT TO ${who} USING (true)`);
    // judge と QA の session は候補が作るが、その名前に前の行が残っていてはいけない。候補が自分の session として lease や会話を
    // 書いてから消し、同じ名前で judge の session を作り直すと、judge が候補の書いた記録で開く。session の行は消させず、
    // judge と QA の session は、その名前の記録がまだどこにも無いときだけ作らせる。
    const untouched = SESSION_TABLES.map((t) => `NOT EXISTS (SELECT 1 FROM ${name}.${t} x WHERE x.session_id = sessions.session_id)`).join(" AND ");
    await client.query(
      `CREATE POLICY candidate_opens_sessions ON ${name}.sessions FOR INSERT TO ${who} WITH CHECK (role NOT IN ('judge', 'qa') OR (${untouched}))`,
    );
    await client.query(
      `CREATE POLICY candidate_changes_its_sessions ON ${name}.sessions FOR UPDATE TO ${who} USING (role NOT IN ('judge', 'qa') OR session_id = role) WITH CHECK (role NOT IN ('judge', 'qa') OR session_id = role)`,
    );

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * 評価の一回が終わったら、その schema を消す。候補の利用者への許しも一緒に消えるので、過去の評価の schema に触れ続けることはなく、
 * 使わなくなった表も Aurora に残らない。
 */
export async function dropEvaluationSchema(client: PoolClient, schema: string): Promise<void> {
  if (!/_eval_/.test(schema)) throw new Error(`Refusing to drop ${schema}, which is not an evaluation schema`);
  await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
}

/**
 * 設定の版の置き場を、本番の schema とは別の schema に作る。持ち主は Outer の改善役の利用者で、ほかの役割の利用者には読むこと
 * だけを許す。trust.md の Outer の改善役が planner と builder の設定に新しい版を足す、を、どの役割のコードからでも書ける表では
 * なく、データベースの権限で守る。
 */
export async function migrateConfigs(client: PoolClient, schema: string, readers: readonly string[]): Promise<void> {
  const name = quoteIdent(schema);
  await client.query("BEGIN");
  try {
    await lockFor(client, "configs", schema);
    // 本番では roles.sql が持ち主を決めて schema を作っておく。在るときは作ろうとしない。作る権限が無くても動けるようにする。
    const exists = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema]);
    if ((exists.rowCount ?? 0) === 0) await client.query(`CREATE SCHEMA ${name}`);
    await client.query(`CREATE TABLE IF NOT EXISTS ${name}.config_versions (
      role text NOT NULL CHECK (role IN ('planner', 'builder')),
      version integer NOT NULL,
      data text NOT NULL,
      author text NOT NULL,
      reason text NOT NULL,
      active boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (role, version)
    )`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS config_versions_one_active ON ${name}.config_versions (role) WHERE active`);
    for (const reader of readers) {
      await client.query(`GRANT USAGE ON SCHEMA ${name} TO ${quoteIdent(reader)}`);
      await client.query(`GRANT SELECT ON ${name}.config_versions TO ${quoteIdent(reader)}`);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/**
 * 本番の schema の表を、一つの役割の利用者に、その役割の session の行だけで使わせる。Meta が自動で merge できるコードは
 * その役割の process でだけ動くが、同じ利用者で全部の表に書けると、judge の作業の session に偽の返事を書いたり、ほかの役割の
 * 会話に知らせを装って書いたりできる。その役割の session の記録と、その役割の名前で始まる作業の session を作ることと、
 * その役割の session への依頼と返事だけを許す。表の持ち主の formica_app は縛られない。表の行の単位の決まりを有効にするので、
 * Outer の改善役の利用者にもすべてを許す。
 */
export async function confineRole(client: PoolClient, schema: string, confined: Confined, others: readonly string[] = []): Promise<void> {
  await client.query("BEGIN");
  try {
    await lockFor(client, "migrations", schema);
    await confineInTransaction(client, schema, confined, others);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/** sessionPrefix は、縛る役割が作ってよい作業の session の名前の頭。ほかの役割の作業の session の名前を先に取らせない。 */
export type Confined = { readonly user: string; readonly role: string; readonly sessionPrefix: string };

async function confineInTransaction(client: PoolClient, schema: string, confined: Confined, others: readonly string[]): Promise<void> {
  const name = quoteIdent(schema);
  const who = quoteIdent(confined.user);
  const role = confined.role.replace(/'/g, "''");
  const mine = (column: string) => `EXISTS (SELECT 1 FROM ${name}.sessions s WHERE s.session_id = ${column} AND s.role = '${role}')`;
  const known = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [confined.user]);
  if ((known.rowCount ?? 0) === 0) return;
  await client.query(`GRANT USAGE ON SCHEMA ${name} TO ${who}`);
  const policy = async (table: string, suffix: string, body: string) => {
    await client.query(`DROP POLICY IF EXISTS ${quoteIdent(`${confined.user}_${suffix}`)} ON ${name}.${table}`);
    await client.query(`CREATE POLICY ${quoteIdent(`${confined.user}_${suffix}`)} ON ${name}.${table} ${body}`);
  };
  const opened = async (table: string) => {
    await client.query(`ALTER TABLE ${name}.${table} ENABLE ROW LEVEL SECURITY`);
    for (const other of others) {
      const known = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [other]);
      if ((known.rowCount ?? 0) === 0) continue;
      await client.query(`DROP POLICY IF EXISTS ${quoteIdent(`${other}_all`)} ON ${name}.${table}`);
      await client.query(`CREATE POLICY ${quoteIdent(`${other}_all`)} ON ${name}.${table} TO ${quoteIdent(other)} USING (true) WITH CHECK (true)`);
    }
  };
  // correlations は外の出来事を待つ task と CI が通った記録の対応で、縛る役割は使わない。行の session を自分のものにすれば
  // 書けてしまうので、許しを与えない。
  // 表の単位の UPDATE と DELETE は与えない。LOCK TABLE は行の決まりを見ず、どちらかがあれば、すべての役割の行を含む表に
  // ACCESS EXCLUSIVE を掛けて、ほかの役割と KEDA と migration を止められる。UPDATE は列の単位で与え、消すのは
  // delete_document_revisions を通す。
  const columnUpdate = async (table: string) => {
    const columns = await client.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position", [schema, table]);
    await client.query(`REVOKE UPDATE, DELETE, TRUNCATE ON ${name}.${table} FROM ${who}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE (${columns.rows.map((c) => quoteColumn(c.column_name)).join(", ")}) ON ${name}.${table} TO ${who}`);
  };
  await client.query(`INSERT INTO ${name}.confined_users (usename, role) VALUES ($1, $2) ON CONFLICT (usename) DO UPDATE SET role = EXCLUDED.role`, [confined.user, confined.role]);
  await client.query(`REVOKE ALL ON ${name}.confined_users FROM ${who}`);
  for (const table of SESSION_TABLES.filter((t) => t !== "correlations")) {
    await columnUpdate(table);
    await opened(table);
    await policy(table, "own", `TO ${who} USING (${mine(`${table}.session_id`)}) WITH CHECK (${mine(`${table}.session_id`)})`);
  }
  await client.query(`REVOKE ALL ON ${name}.correlations FROM ${who}`);
  // session の行で書き換えてよいのは、眠りと閉じたかどうかの列だけ。名前や持ち主を書き換えられると、これから作られる judge の
  // session の名前を先に名乗り、その依頼を自分で拾って止められる。
  await client.query(`REVOKE UPDATE ON ${name}.sessions FROM ${who}`);
  await client.query(`GRANT SELECT, INSERT ON ${name}.sessions TO ${who}`);
  await client.query(`GRANT UPDATE (active, wake_at, status, policy_version) ON ${name}.sessions TO ${who}`);
  await opened("sessions");
  await policy("sessions", "see", `FOR SELECT TO ${who} USING (true)`);
  await policy("sessions", "wake", `FOR UPDATE TO ${who} USING (role = '${role}') WITH CHECK (role = '${role}')`);
  const sessionPrefix = confined.sessionPrefix.replace(/'/g, "''").replace(/[%_\\]/g, "\\$&");
  // 作れるのは、この役割の名前で始まり、この役割の session が持つ作業の session だけ。judge や QA の作業の session の名前を先に
  // 取り、その依頼を自分で拾って偽の返事をすることはできない。
  await policy(
    "sessions",
    "desk",
    `FOR INSERT TO ${who} WITH CHECK (role = '${role}' AND session_id LIKE '${sessionPrefix}%' AND ${mine("(sessions.owner ->> 'sessionId')")})`,
  );
  await client.query(`REVOKE UPDATE ON ${name}.mailbox FROM ${who}`);
  await client.query(`GRANT SELECT, INSERT ON ${name}.mailbox TO ${who}`);
  await client.query(`GRANT UPDATE (attempts, last_error, dead_at, acked_at) ON ${name}.mailbox TO ${who}`);
  await opened("mailbox");
  await policy("mailbox", "read", `FOR SELECT TO ${who} USING (${mine("mailbox.session_id")})`);
  await policy("mailbox", "ack", `FOR UPDATE TO ${who} USING (${mine("mailbox.session_id")}) WITH CHECK (${mine("mailbox.session_id")})`);
  // 依頼も返事も、この役割の session にだけ書ける。ほかの役割の会話に知らせを装って書いたり、judge の作業の session の返事を
  // 偽ったりできないようにする。
  await policy("mailbox", "send", `FOR INSERT TO ${who} WITH CHECK (${mine("mailbox.session_id")})`);
  // 前の版は、PM の task への返事を別の policy で許していた。残ると、ほかの役割の会話に書ける道が開いたままになる。
  await client.query(`DROP POLICY IF EXISTS ${quoteIdent(`${confined.user}_reply`)} ON ${name}.mailbox`);
  // 道具の覚え書きは役割をまたいで読む。書けるのは自分の役割の session から出た覚え書きだけにし、ほかの役割の名で書いた
  // 覚え書きを planner に読ませることはできない。ほかの表は使わせない。
  await client.query(`GRANT SELECT, INSERT ON ${name}.memories TO ${who}`);
  await opened("memories");
  await policy("memories", "see", `FOR SELECT TO ${who} USING (true)`);
  await policy("memories", "write", `FOR INSERT TO ${who} WITH CHECK (${mine("memories.source_session")})`);
  // スケールの指標は、自分の役割の行だけを書ける。ほかの役割の負荷や LLM の呼び出しを装って、その役割を縮めたり待たせたりは
  // できない。固定層の上限は読むだけで、書けるのは formica_app で動く dispatcher だけ。
  for (const table of ["worker_status", "role_models", "llm_calls"]) {
    await columnUpdate(table);
    await opened(table);
    await policy(table, "see", `FOR SELECT TO ${who} USING (true)`);
    await policy(table, "write", `FOR INSERT TO ${who} WITH CHECK (role = '${role}')`);
    await policy(table, "change", `FOR UPDATE TO ${who} USING (role = '${role}') WITH CHECK (role = '${role}')`);
    await policy(table, "remove", `FOR DELETE TO ${who} USING (role = '${role}')`);
  }
  await client.query(`REVOKE ALL ON ${name}.scaling_limits FROM ${who}`);
  await client.query(`GRANT SELECT ON ${name}.scaling_limits TO ${who}`);
  // 監査の記録は足すだけで、読ませない。役割の名は trigger がこの利用者の役割に書き換えるので、ほかの役割を騙れない。
  await client.query(`REVOKE ALL ON ${name}.audit_log, ${name}.audit_head FROM ${who}`);
  await client.query(`GRANT INSERT ON ${name}.audit_log TO ${who}`);
  // push の許しは、この役割の session のものだけを足し、手放すときに revoked_at だけを書ける。取り消しの表には触れさせない。
  // 自分で取り消しを外せると、人が止めた session がまた push できる。取り消された session の許しを足しても、proxy が取り消しを
  // 見て断る。
  await client.query(`REVOKE ALL ON ${name}.grants, ${name}.revocations FROM ${who}`);
  await client.query(`GRANT SELECT, INSERT ON ${name}.grants TO ${who}`);
  await client.query(`GRANT UPDATE (revoked_at) ON ${name}.grants TO ${who}`);
  await opened("grants");
  await policy("grants", "see", `FOR SELECT TO ${who} USING (role = '${role}')`);
  await policy("grants", "write", `FOR INSERT TO ${who} WITH CHECK (role = '${role}' AND revoked_at IS NULL AND ${mine("grants.session_id")})`);
  await policy("grants", "end", `FOR UPDATE TO ${who} USING (role = '${role}') WITH CHECK (role = '${role}' AND revoked_at IS NOT NULL)`);
  await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${name} TO ${who}`);
}

/**
 * shareSchema と confineRole を、migrate と同じ lock の下で、入れる形が前と変わったときだけ流す。形は、入れる関数の
 * コード、migration の最後の版、頼まれた利用者と、そのうち database に在る利用者から決める。利用者が後から作られたときや、
 * 表が足されたときにも入れ直す。
 */
export async function applyGrants(client: PoolClient, schema: string, grants: { readonly shareWith: readonly string[]; readonly confine: readonly Confined[] }): Promise<void> {
  if (grants.shareWith.length === 0 && grants.confine.length === 0) return;
  const name = quoteIdent(schema);
  await client.query("BEGIN");
  try {
    await lockFor(client, "migrations", schema);
    const users = [...grants.shareWith, ...grants.confine.map((c) => c.user)];
    const known = await client.query<{ rolname: string }>("SELECT rolname FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname", [users]);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ code: shareSchema.toString() + confineInTransaction.toString(), migration: MIGRATIONS.at(-1)?.version, grants, known: known.rows.map((r) => r.rolname) }))
      .digest("hex");
    const table = await client.query("SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'grants_applied'", [schema]);
    const recorded = (table.rowCount ?? 0) > 0;
    if (recorded && ((await client.query(`SELECT 1 FROM ${name}.grants_applied WHERE fingerprint = $1`, [fingerprint])).rowCount ?? 0) > 0) {
      await client.query("COMMIT");
      return;
    }
    if (grants.shareWith.length > 0) await shareSchema(client, schema, grants.shareWith);
    for (const confined of grants.confine) await confineInTransaction(client, schema, confined, grants.shareWith);
    if (recorded) await client.query(`INSERT INTO ${name}.grants_applied (fingerprint) VALUES ($1) ON CONFLICT DO NOTHING`, [fingerprint]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

/** 本番の schema の持ち主が、その表をほかの利用者にも使わせる。Outer の改善役は自分の利用者で本番の session の表を使う。 */
export async function shareSchema(client: PoolClient, schema: string, users: readonly string[]): Promise<void> {
  const name = quoteIdent(schema);
  for (const user of users) {
    const who = quoteIdent(user);
    const known = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [user]);
    if ((known.rowCount ?? 0) === 0) continue;
    await client.query(`GRANT USAGE ON SCHEMA ${name} TO ${who}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${name} TO ${who}`);
    await client.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA ${name} TO ${who}`);
    // 本番の schema の設定の版の表は使わせない。設定の版は Outer の改善役が持つ別の schema にある。
    await client.query(`REVOKE ALL ON ${name}.config_versions FROM ${who}`);
    // 監査の記録は足すことと読むことだけ。push の許しと取り消しは、builder と人のためのもので、Outer の改善役は触れない。
    await client.query(`REVOKE ALL ON ${name}.audit_head, ${name}.grants, ${name}.revocations FROM ${who}`);
    await client.query(`REVOKE UPDATE, DELETE, TRUNCATE ON ${name}.audit_log FROM ${who}`);
  }
}
