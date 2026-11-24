-- roles.sql に、psql の変数で受け取ったパスワードを設定として渡してから流す。
SELECT set_config('formica.app_password', :'app_password', false);
SELECT set_config('formica.outer_password', :'outer_password', false);
SELECT set_config('formica.builder_password', :'builder_password', false);
SELECT set_config('formica.evaluation_password', :'evaluation_password', false);
SELECT set_config('formica.candidate_password', :'candidate_password', false);
\i /etc/formica-database/roles.sql
