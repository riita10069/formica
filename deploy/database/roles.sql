-- formica のデータベースの利用者を、本番の役割と評価の Job とで分ける。Aurora の管理者で一度だけ流し、何度流しても同じになる。
-- 本番の schema は formica_app が作って持つ。formica_evaluation は自分が作る評価の schema だけを持ち、本番の schema には
-- 触れない。評価される formica のコードが、本番の設定の表や mailbox に書けないようにするため。
-- formica_candidate は Meta の候補の formica を流す Job だけが使い、schema を作れず、採点する Job が許した schema にしか触れない。
-- 同じ時に走るほかの評価の schema を、評価される候補のコードが読み書きできないようにするため。
-- formica_outer は Outer の改善役だけが使い、設定の版の schema を持つ。ほかの役割の formica_app は設定の版を読むことしかできない。
-- formica_builder は builder だけが使い、builder の session の行と、builder の作業の session と、その間の依頼と返事しか書けない。
-- Meta が自動で merge できるコードは builder の process で動くので、その process から judge やほかの役割を騙れないようにする。
-- formica_temporal は Temporal の server だけが使い、Temporal の永続化と検索の database を持つ。formica の schema には触れない。
-- パスワードは、流す側が formica.app_password、formica.outer_password、formica.builder_password、formica.evaluation_password、formica.candidate_password、formica.temporal_password の設定で渡す。
DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['formica_app', 'formica_outer', 'formica_builder', 'formica_evaluation', 'formica_candidate', 'formica_temporal'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = name) THEN
      EXECUTE format('CREATE ROLE %I LOGIN', name);
    END IF;
    -- SUPERUSER と BYPASSRLS は既定で無く、Aurora の管理者は superuser ではないのでこの二つを書けない。書けるものだけを決める。
    EXECUTE format('ALTER ROLE %I NOCREATEDB NOCREATEROLE LOGIN PASSWORD %L', name,
      current_setting(CASE name WHEN 'formica_app' THEN 'formica.app_password' WHEN 'formica_outer' THEN 'formica.outer_password' WHEN 'formica_builder' THEN 'formica.builder_password' WHEN 'formica_evaluation' THEN 'formica.evaluation_password' WHEN 'formica_temporal' THEN 'formica.temporal_password' ELSE 'formica.candidate_password' END));
    -- Meta が自動で merge できる builder のコードと、誰もレビューしていない Meta の候補は、本番と同じ Aurora につなぐ。接続を開き
    -- 続けると max_connections を使い切り、本番の Pod も dispatcher も KEDA もつなげなくなるので、この二つの利用者の接続の数を
    -- 縛る。builder は Pod ごとに 20 本で、同梱の builder の Agent の上限の 16 Pod と、入れ替えの間に一つ多く立つ分の 17 Pod 分。
    -- builder の上限を上げるときは、ここも上げる。候補は流す Job の一つの pool の 20 本に、間に合わせの分を足す。
    -- ほかの利用者は縛らない。
    EXECUTE format('ALTER ROLE %I CONNECTION LIMIT %s', name, CASE name WHEN 'formica_builder' THEN 340 WHEN 'formica_candidate' THEN 40 ELSE -1 END);
    -- schema を作れるのは、評価の一回ごとに schema を作る formica_evaluation だけ。本番の schema と設定の版の schema は、
    -- 下でそれぞれの持ち主に作っておく。どの Pod が先に起きても、持ち主が変わらないようにする。
    IF name = 'formica_evaluation' THEN
      EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO %I', current_database(), name);
    ELSE
      EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), name);
      EXECUTE format('REVOKE CREATE ON DATABASE %I FROM %I', current_database(), name);
    END IF;
  END LOOP;
  -- public の schema には誰も書けないようにし、利用者どうしが schema の外で混ざらないようにする。
  EXECUTE 'REVOKE CREATE ON SCHEMA public FROM PUBLIC';
  -- 本番の schema は formica_app が、設定の版の schema と表は formica_outer が持つ。持ち主を決めて作るには、その利用者に
  -- SET ROLE できなければならない。Aurora の管理者は superuser ではないので、作る間だけ二人の利用者に SET ROLE できるようにし、
  -- 作り終えたら外す。
  EXECUTE format('GRANT formica_app, formica_outer TO %I WITH SET TRUE, INHERIT FALSE', current_user);
  EXECUTE 'CREATE SCHEMA IF NOT EXISTS formica AUTHORIZATION formica_app';
  EXECUTE 'CREATE SCHEMA IF NOT EXISTS formica_configs AUTHORIZATION formica_outer';
  -- 設定の版の表も、Outer の Pod が起きる前に作っておく。Outer は使わない間 0 まで縮むので、Outer が起きるまで表が無いと、
  -- planner と builder が設定を読めない。
  EXECUTE 'SET ROLE formica_outer';
  EXECUTE $t$CREATE TABLE IF NOT EXISTS formica_configs.config_versions (
    role text NOT NULL CHECK (role IN ('planner', 'builder')),
    version integer NOT NULL,
    data text NOT NULL,
    author text NOT NULL,
    reason text NOT NULL,
    active boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (role, version)
  )$t$;
  EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS config_versions_one_active ON formica_configs.config_versions (role) WHERE active';
  EXECUTE 'GRANT USAGE ON SCHEMA formica_configs TO formica_app, formica_builder';
  EXECUTE 'GRANT SELECT ON formica_configs.config_versions TO formica_app, formica_builder';
  EXECUTE 'RESET ROLE';
  EXECUTE format('REVOKE formica_app, formica_outer FROM %I', current_user);
END
$$;
