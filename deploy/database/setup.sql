-- roles.sql に、psql の変数で受け取ったパスワードを設定として渡してから流す。
-- パスワードを設定に渡す。結果を表示すると Job の log に値が残るので、この間の出力は捨てる。
\o /dev/null
SELECT set_config('formica.app_password', :'app_password', false);
SELECT set_config('formica.outer_password', :'outer_password', false);
SELECT set_config('formica.builder_password', :'builder_password', false);
SELECT set_config('formica.evaluation_password', :'evaluation_password', false);
SELECT set_config('formica.candidate_password', :'candidate_password', false);
SELECT set_config('formica.temporal_password', :'temporal_password', false);
\o
\i /etc/formica-database/roles.sql
-- Temporal の永続化と検索の database。formica_temporal が持つ。CREATE DATABASE は DO の中では流せないので、psql の \gexec で流す。
-- 持ち主を決めて作るには、その利用者に SET ROLE できなければならないので、作る間だけ管理者に渡す。
GRANT formica_temporal TO CURRENT_USER WITH SET TRUE, INHERIT FALSE;
SELECT format('CREATE DATABASE %I OWNER formica_temporal', d) FROM unnest(ARRAY['temporal', 'temporal_visibility']) AS d
  WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = d) \gexec
REVOKE formica_temporal FROM CURRENT_USER;
