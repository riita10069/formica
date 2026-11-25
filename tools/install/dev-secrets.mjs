// 外部サービスを mock で代える開発の instance の秘密を、Secrets Manager に入れる。本物の GitHub、Slack、Sentry の
// トークンは使わない。値は乱数で作り、表示も引数にも出さない。AWS CLI には、自分だけが読める一時ファイルで渡してすぐ消す。
// 値がもう入っている秘密は書き換えない。
// 使い方: node tools/install/dev-secrets.mjs <terraform output -json の結果> [--database-only] [--rotate-database]
// --database-only は、Aurora の利用者のパスワードと接続の URL だけを、まだ無い値だけ乱数で入れる。本物の GitHub や Slack を
// 使う instance でも流してよく、版を上げて Temporal のように利用者が増えたときも、deploy.sh の前にこれで足りない値を足す。
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const outputs = JSON.parse(readFileSync(process.argv[2], "utf8"));
const out = (name) => {
  const value = outputs[name]?.value;
  if (value === undefined) throw new Error(`terraform output ${name} is missing`);
  return value;
};
const name = out("name");
const region = out("region");
const endpoint = out("database_endpoint");
const random = (prefix = "") => `${prefix}${randomBytes(24).toString("base64url")}`;
const aws = (args) => {
  try {
    return execFileSync("aws", ["--region", region, ...args], { stdio: ["ignore", "pipe", "pipe"] }).toString();
  } catch (error) {
    // 誤りの文だけを返す。呼び出しの中身は出さない。
    // 値は一時ファイルで渡すので、元の誤りにも呼び出しの中身は入らない。
    throw new Error(`aws ${args.slice(0, 2).join(" ")} failed: ${String(error.stderr ?? "").slice(0, 300)}`, { cause: error });
  }
};
const put = (id, value) => {
  const dir = mkdtempSync(join(tmpdir(), "formica-secret-"));
  const file = join(dir, "value.json");
  try {
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    aws(["secretsmanager", "put-secret-value", "--secret-id", id, "--secret-string", `file://${file}`, "--query", "VersionId", "--output", "text"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const hasValue = (id) => {
  try {
    aws(["secretsmanager", "get-secret-value", "--secret-id", id, "--query", "VersionId", "--output", "text"]);
    return true;
  } catch {
    return false;
  }
};

// 既に値のある秘密は読み戻して使う。database の URL は database-roles のパスワードから作るので、同じ値でそろえる。
const existing = (id) => JSON.parse(aws(["secretsmanager", "get-secret-value", "--secret-id", id, "--query", "SecretString", "--output", "text"]));

const ROLES = ["triage", "pm", "qa", "planner", "builder", "judge", "outer", "meta", "scorer"];
const users = { app: "formica_app", outer: "formica_outer", builder: "formica_builder", evaluation: "formica_evaluation", candidate: "formica_candidate", temporal: "formica_temporal" };

// --rotate-database を付けると、利用者のパスワードを作り直し、接続の URL も書き直す。database の Job を流し直すと Aurora にも届く。
const rotate = process.argv.includes("--rotate-database");
const kept = hasValue(`${name}/database-roles`) && !rotate ? existing(`${name}/database-roles`) : {};
// 前からある利用者のパスワードは残し、新しく足した利用者のパスワードだけを作る。
const passwords = Object.fromEntries(Object.keys(users).map((u) => [`${u}-password`, kept[`${u}-password`] ?? random()]));
const added = Object.keys(users).some((u) => kept[`${u}-password`] === undefined);
const url = (user) => `postgresql://${users[user]}:${encodeURIComponent(passwords[`${user}-password`])}@${endpoint}:5432/formica?sslmode=verify-full&sslrootcert=/etc/formica-ca/rds-ca.pem`;

const mocks = hasValue(`${name}/mocks`)
  ? existing(`${name}/mocks`)
  : {
      "github-token": random("ghs_"),
      "github-webhook-secret": random(),
      "sentry-client-secret": random(),
      "slack-bot-token": random("xoxb-"),
      "slack-app-token": random("xapp-"),
      "graph-token": random(),
      "admin-token": random(),
      tokens: Object.fromEntries(ROLES.map((role) => [role, random(`ghs_${role}_`)])),
    };
// mock の GitHub は、役割の App のトークンから login を返す。本物の GitHub App の login と同じ形にする。
const apps = Object.fromEntries(ROLES.map((role) => [mocks.tokens[role], `${name}-${role}[bot]`]));

const values = {
  "database-roles": passwords,
  // Temporal の server は、自分のパスワードだけを別の秘密から読む。
  "temporal-database": { password: passwords["temporal-password"] },
  database: { url: url("app") },
  "database-outer": { url: url("outer") },
  "database-builder": { url: url("builder") },
  "database-evaluation": { url: url("evaluation") },
  "database-candidate": { url: url("candidate") },
  ...Object.fromEntries(ROLES.map((role) => [`github-${role}`, { token: mocks.tokens[role] }])),
  slack: { "bot-token": mocks["slack-bot-token"], "app-token": mocks["slack-app-token"] },
  outlook: { "graph-token": mocks["graph-token"] },
  webhooks: { github: mocks["github-webhook-secret"], sentry: mocks["sentry-client-secret"] },
  mcp: {},
  mocks: { ...mocks, "github-apps": JSON.stringify(apps) },
};

// パスワードを持つ秘密。database-roles を書き直すときは、同じパスワードを持つ temporal-database も書き直す。
// 片方だけを書くと、setup の Job が変えたパスワードと、Temporal の server が読むパスワードがずれる。
const holdsPassword = (key) => key.startsWith("database") || key === "temporal-database";
const databaseOnly = process.argv.includes("--database-only");
for (const [key, value] of Object.entries(values)) {
  const id = `${name}/${key}`;
  // 本物の外のサービスを使う instance では、mock のトークンを書かない。
  if (databaseOnly && !holdsPassword(key)) continue;
  if (hasValue(id) && !(rotate && holdsPassword(key)) && !(added && (key === "database-roles" || key === "temporal-database"))) {
    console.log(`${id}: already set, left as it is`);
    continue;
  }
  put(id, value);
  console.log(`${id}: set`);
}
