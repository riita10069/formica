-- formica のデータベースの利用者を、本番の役割と評価の Job とで分ける。Aurora の管理者で一度だけ流し、何度流しても同じになる。
-- 本番の schema は formica_app が作って持つ。formica_evaluation は自分が作る評価の schema だけを持ち、本番の schema には
-- 触れない。評価される formica のコードが、本番の設定の表や mailbox に書けないようにするため。
-- パスワードは、流す側が formica.app_password と formica.evaluation_password の設定で渡す。
DO $$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['formica_app', 'formica_evaluation'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = name) THEN
      EXECUTE format('CREATE ROLE %I LOGIN', name);
    END IF;
    EXECUTE format('ALTER ROLE %I NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS LOGIN PASSWORD %L', name,
      current_setting(CASE name WHEN 'formica_app' THEN 'formica.app_password' ELSE 'formica.evaluation_password' END));
    EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO %I', current_database(), name);
  END LOOP;
  -- public の schema には誰も書けないようにし、利用者どうしが schema の外で混ざらないようにする。
  EXECUTE 'REVOKE CREATE ON SCHEMA public FROM PUBLIC';
END
$$;
