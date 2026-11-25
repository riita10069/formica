-- roles.sql に、psql の変数で受け取ったパスワードを設定として渡してから流す。
-- パスワードを設定に渡す。結果を表示すると Job の log に値が残るので、この間の出力は捨てる。
\o /dev/null
SELECT set_config('formica.app_password', :'app_password', false);
SELECT set_config('formica.outer_password', :'outer_password', false);
SELECT set_config('formica.builder_password', :'builder_password', false);
SELECT set_config('formica.evaluation_password', :'evaluation_password', false);
SELECT set_config('formica.candidate_password', :'candidate_password', false);
\o
\i /etc/formica-database/roles.sql
