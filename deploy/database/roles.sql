-- formica のデータベースの利用者を、本番の役割と評価の Job とで分ける。Aurora の管理者で一度だけ流し、何度流しても同じになる。
-- 本番の schema は formica_app が作って持つ。formica_evaluation は自分が作る評価の schema だけを持ち、本番の schema には
-- 触れない。評価される formica のコードが、本番の設定の表や mailbox に書けないようにするため。
-- formica_candidate は Meta の候補の formica を流す Job だけが使い、schema を作れず、採点する Job が許した schema にしか触れない。
-- 同じ時に走るほかの評価の schema を、評価される候補のコードが読み書きできないようにするため。
-- formica_outer は Outer の改善役だけが使い、設定の版の schema を持つ。ほかの役割の formica_app は設定の版を読むことしかできない。
-- formica_builder は builder だけが使い、builder の session の行と、PM の task への build の返事しか書けない。Meta が自動で
-- merge できるコードは builder の process で動くので、その process から publisher や judge の役を騙れないようにする。
-- パスワードは、流す側が formica.app_password、formica.outer_password、formica.builder_password、formica.evaluation_password、formica.candidate_password の設定で渡す。
DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['formica_app', 'formica_outer', 'formica_builder', 'formica_evaluation', 'formica_candidate'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = name) THEN
      EXECUTE format('CREATE ROLE %I LOGIN', name);
    END IF;
    EXECUTE format('ALTER ROLE %I NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS LOGIN PASSWORD %L', name,
      current_setting(CASE name WHEN 'formica_app' THEN 'formica.app_password' WHEN 'formica_outer' THEN 'formica.outer_password' WHEN 'formica_builder' THEN 'formica.builder_password' WHEN 'formica_evaluation' THEN 'formica.evaluation_password' ELSE 'formica.candidate_password' END));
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
  -- 本番の schema は formica_app が、設定の版の schema は formica_outer が持つ。
  EXECUTE 'CREATE SCHEMA IF NOT EXISTS formica AUTHORIZATION formica_app';
  EXECUTE 'CREATE SCHEMA IF NOT EXISTS formica_configs AUTHORIZATION formica_outer';
END
$$;
