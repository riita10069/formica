// deploy の manifest に、Terraform の出力と instance の設定から値を差し込む。
// 使い方: node tools/manifests/render.mjs <terraform output -json の結果> <instance の設定> <出力ディレクトリ>
// manifest の ${NAME} は、ここで決めた名前だけを受け付ける。知らない名前や、値の無い名前があれば何も書かずに止まる。
import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export function values(outputs, instance) {
  const out = (name) => {
    const value = outputs[name]?.value;
    if (value === undefined || value === null) throw new Error(`terraform output ${name} is missing`);
    return value;
  };
  const images = out("images");
  const tag = (name) => {
    const t = instance.tags?.[name];
    // tag は書き換えられないので、同じ名前で別のイメージを掴まない。latest は使わない。
    if (typeof t !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(t) || t === "latest") throw new Error(`instance tag ${name} must be a fixed tag`);
    return `${images[name]}:${t}`;
  };
  if (typeof instance.formicaRepo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(instance.formicaRepo)) throw new Error("instance formicaRepo must be owner/repo");
  return {
    OBJECTS_BUCKET: out("buckets").objects,
    FIXED_BUCKET: out("buckets").fixed,
    HOLDOUT_BUCKET: out("buckets").holdout,
    EVENT_BUS: out("event_bus").bus,
    INBOX_QUEUE_URL: out("event_bus").inbox_queue,
    ALARM_QUEUE_URL: out("event_bus").alarm_queue,
    REPLAY_ARCHIVE_ARN: out("event_bus").archive,
    REPLAY_BUS_ARN: out("event_bus").bus_arn,
    REPLAY_RULE_ARN: out("event_bus").replay_rule,
    SCORER_REPLAY_RULE_ARN: out("event_bus").scorer_rule,
    SCORER_REPLAY_QUEUE_URL: out("event_bus").scorer_queue,
    REPLAY_QUEUE_URL: out("event_bus").replay_queue,
    AWS_REGION: out("region"),
    VPC_CIDR: out("vpc_cidr"),
    CLUSTER_NAME: out("cluster_name"),
    NAME: out("name"),
    USAGE_BUCKET: out("usage").bucket,
    USAGE_PREFIX: out("usage").prefix,
    RUNNER_ROLE_NAME: out("usage").runner_role,
    DATABASE_ENDPOINT: out("database_endpoint"),
    DATABASE_ADMIN_SECRET: out("database_admin_secret"),
    DATABASE_ADMIN_READER_ROLE: out("database_admin_reader_role"),
    FORMICA_REPO: instance.formicaRepo,
    IMAGE_HARNESS: tag("harness"),
    IMAGE_SANDBOX: tag("sandbox"),
    IMAGE_OPERATOR: tag("operator"),
    IMAGE_EVALUATOR: tag("evaluator"),
    IMAGE_HARNESS_REPOSITORY: images.harness,
    IMAGE_EVALUATOR_REPOSITORY: images.evaluator,
  };
}

export function substitute(text, table, where) {
  return text.replace(/\$\{([A-Z0-9_]+)\}/g, (_m, name) => {
    const value = table[name];
    if (typeof value !== "string" || value === "") throw new Error(`${where}: unknown or empty \${${name}}`);
    return value;
  });
}

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

export function render(deploy, table, outDir) {
  const rendered = files(deploy).map((path) => {
    const rel = relative(deploy, path);
    return { rel, text: path.endsWith(".yaml") ? substitute(readFileSync(path, "utf8"), table, rel) : undefined, path };
  });
  for (const { rel, text, path } of rendered) {
    const target = join(outDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    if (text === undefined) cpSync(path, target);
    else writeFileSync(target, text);
  }
  return rendered.length;
}

// 同じファイルを symlink 越しに呼んでも動くよう、実際の path で比べる。
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [outputsPath, instancePath, outDir] = process.argv.slice(2);
  const table = values(JSON.parse(readFileSync(outputsPath, "utf8")), JSON.parse(readFileSync(instancePath, "utf8")));
  const deploy = join(dirname(fileURLToPath(import.meta.url)), "../../deploy");
  process.stdout.write(`${render(deploy, table, outDir)} files\n`);
}
