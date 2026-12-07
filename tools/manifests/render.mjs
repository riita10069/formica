// deploy の manifest に、Terraform の出力と instance の設定から値を差し込む。
// 使い方: node tools/manifests/render.mjs <terraform output -json の結果> <instance の設定> <出力ディレクトリ> [固定層の rules.json]
// rules.json を渡せば、その denylist の images にある digest のイメージを書き出さずに止まる。
// manifest の ${NAME} は、ここで決めた名前だけを受け付ける。知らない名前や、値の無い名前があれば何も書かずに止まる。
import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/**
 * instance の tags の一つを、イメージの参照にする。tag、tag@sha256:<digest>、sha256:<digest> のどれかを受け、digest があれば
 * digest で引く。tag は registry の側で付け替えられるが、digest は中身そのものを指す。push-images.sh と release の workflow は
 * tag@sha256 の形を出すので、それを書けば digest で動く。tag だけのときも latest は断る。
 */
export function imageRef(repository, value, name) {
  if (typeof value !== "string") throw new Error(`instance tag ${name} must be a fixed tag or a digest`);
  const at = value.indexOf("@");
  const tag = at < 0 ? (DIGEST.test(value) ? undefined : value) : value.slice(0, at);
  const digest = at < 0 ? (DIGEST.test(value) ? value : undefined) : value.slice(at + 1);
  if (digest !== undefined && !DIGEST.test(digest)) throw new Error(`instance tag ${name} has a malformed digest`);
  if (tag !== undefined && (!TAG.test(tag) || (tag === "latest" && digest === undefined))) throw new Error(`instance tag ${name} must be a fixed tag or a digest`);
  return `${repository}${tag === undefined ? "" : `:${tag}`}${digest === undefined ? "" : `@${digest}`}`;
}

/**
 * 固定層の denylist の images にあるイメージを断る。digest の無い参照は中身が決まらず確かめられないので、断る digest が一つでも
 * あれば、digest の無い参照も断る。harness の packages/core の deniedImage と同じ決まり。
 */
export function checkDenied(ref, rules) {
  const denied = rules?.denylist?.images ?? [];
  if (denied.length === 0) return ref;
  const digest = /@(sha256:[0-9a-f]{64})$/.exec(ref)?.[1];
  if (digest === undefined) throw new Error(`${ref} has no digest, so it cannot be checked against the fixed layer's image denylist`);
  if (denied.includes(digest)) throw new Error(`${ref} is on the fixed layer's image denylist`);
  return ref;
}

export function values(outputs, instance, rules) {
  const out = (name) => {
    const value = outputs[name]?.value;
    if (value === undefined || value === null) throw new Error(`terraform output ${name} is missing`);
    return value;
  };
  const images = out("images");
  const tag = (name) => checkDenied(imageRef(images[name], instance.tags?.[name], name), rules);
  const sandbox = tag("sandbox");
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
    KUBE_API_IP: out("kubernetes_api_service_ip"),
    KUBE_DNS_IP: out("kubernetes_dns_service_ip"),
    CLUSTER_NAME: out("cluster_name"),
    AGENT_ROLE_ARNS: JSON.stringify(out("agent_role_arns")),
    NAME: out("name"),
    USAGE_BUCKET: out("usage").bucket,
    USAGE_PREFIX: out("usage").prefix,
    RUNNER_ROLE_NAME: out("usage").runner_role,
    DATABASE_ENDPOINT: out("database_endpoint"),
    DATABASE_ADMIN_SECRET: out("database_admin_secret"),
    DATABASE_ADMIN_READER_ROLE: out("database_admin_reader_role"),
    FORMICA_REPO: instance.formicaRepo,
    IMAGE_HARNESS: tag("harness"),
    IMAGE_SANDBOX: sandbox,
    IMAGE_OPERATOR: tag("operator"),
    IMAGE_EVALUATOR: tag("evaluator"),
    // sandbox の pool ごとのイメージ。builder は commit と証拠に、どのイメージの sandbox で確かめたかを残す。
    SANDBOX_IMAGES: JSON.stringify({ node: sandbox, ...Object.fromEntries(Object.entries(instance.pools ?? {}).filter(([, image]) => typeof image === "string")) }),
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

/** sandbox の雛形を置く manifest。builder、judge、採点、評価、Meta の sandbox の namespace ごとに一つある。 */
export const SANDBOX_MANIFESTS = ["sandbox/template.yaml", "judge-sandbox/sandbox.yaml", "scorer-sandbox/sandbox.yaml", "evaluation-sandbox/sandbox.yaml", "meta-sandbox/sandbox.yaml"];

/**
 * instance の pools に書いた製品ごとの sandbox の雛形を足す。どの namespace でも formica の node の雛形を写し、名前とイメージだけを
 * 替える。runtimeClass、node の選び方、権限の無い ServiceAccount、registry の proxy だけに出る設定は、formica の雛形のまま引き継ぐ。
 * rig の pool は、この名前を選ぶ。イメージは formica の sandbox のイメージから作り、sandboxd を持たせる。
 */
export function addPools(outDir, pools, rules) {
  const entries = Object.entries(pools ?? {});
  if (entries.length === 0) return [];
  const written = [];
  for (const [pool, image] of entries) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(pool) || pool === "node") throw new Error(`pool ${pool} must be a lowercase name other than node`);
    if (typeof image !== "string" || !/^[\w./:-]+(@sha256:[0-9a-f]{64}|:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$/.test(image) || image.endsWith(":latest")) throw new Error(`pool ${pool} needs an image with a fixed tag or digest`);
    checkDenied(image, rules);
  }
  for (const manifest of SANDBOX_MANIFESTS) {
    const path = join(outDir, manifest);
    const docs = readFileSync(path, "utf8").split(/\n---\n/);
    const template = docs.find((d) => /^kind: SandboxTemplate$/m.test(d) && /^ {2}name: node-toolchain$/m.test(d));
    const warm = docs.find((d) => /^kind: SandboxWarmPool$/m.test(d) && /^ {2}name: node$/m.test(d));
    if (template === undefined || warm === undefined) throw new Error(`${manifest} has no node-toolchain template and node warm pool to copy`);
    const out = [];
    for (const [pool, image] of entries) {
      const lines = template.replace(/^ {2}name: node-toolchain$/m, `  name: ${pool}-toolchain`).split("\n");
      // sandbox の container のイメージだけを替える。
      const at = lines.findIndex((l) => /^\s+- name: sandbox$/.test(l));
      const img = lines.findIndex((l, i) => i > at && /^\s+image: /.test(l));
      if (at < 0 || img < 0) throw new Error(`${manifest} has no sandbox container to copy`);
      lines[img] = lines[img].replace(/image: .*/, `image: ${image}`);
      out.push(lines.join("\n"), warm.replace(/^ {2}name: node$/m, `  name: ${pool}`).replace(/^ {4}name: node-toolchain$/m, `    name: ${pool}-toolchain`));
    }
    const target = join(dirname(path), "pools.yaml");
    writeFileSync(target, `# instance の pools から render.mjs が書き出した、製品ごとの sandbox の雛形。\n${out.join("\n---\n")}\n`);
    written.push(relative(outDir, target));
  }
  // sandbox の claim の admission は、名指した pool からしか取らせない。足した pool の名前も許す。名前は上で小文字と - だけに
  // 限っているので、CEL の文字列にそのまま書ける。
  const admission = join(outDir, "sandbox/admission.yaml");
  const allowed = ["node", ...entries.map(([pool]) => pool)].map((p) => `'${p}'`).join(", ");
  const policy = readFileSync(admission, "utf8");
  const poolsLine = /^( {6}expression: )"\['node'\]"$/m;
  if (!poolsLine.test(policy)) throw new Error("sandbox/admission.yaml no longer lists the node warm pool in its pools variable; update addPools");
  writeFileSync(admission, policy.replace(poolsLine, `$1"[${allowed}]"`));
  const kustomization = join(outDir, "kustomization.yaml");
  writeFileSync(kustomization, readFileSync(kustomization, "utf8").replace(/^resources:\n/m, `resources:\n${written.map((w) => `  - ${w}`).join("\n")}\n`));
  return written;
}

const MOCK_GITHUB = "http://mock-github.formica-mocks.svc:8080";

/**
 * instance の github を real にしたとき、認証の proxy を mock ではなく本物の GitHub につなぐ。役割の harness は今までどおり
 * 認証の proxy に名乗るだけで、GitHub に出るのは proxy だけ。GitHub の名前だけを通す egress の proxy を足し、認証の proxy の Pod
 * だけがそこに出られるようにする。AWS の API と cluster の中は egress の proxy を通さない。egress の proxy が GitHub のほかの
 * 宛先を断るので、NO_PROXY を書き漏らしても外には出ない。
 */
export function useRealGitHub(outDir, table, app, repositories = []) {
  if (app !== undefined && !/^[a-z0-9][a-z0-9-]{0,33}$/.test(app)) throw new Error(`githubApp must be a GitHub App slug, not ${app}`);
  if (!Array.isArray(repositories) || repositories.some((r) => typeof r !== "string" || !/^[A-Za-z0-9._-]{1,100}$/.test(r))) throw new Error("githubRepositories must be repository names without the owner");
  const path = join(outDir, "credential-proxy/proxy.yaml");
  const text = readFileSync(path, "utf8");
  const api = `            - { name: FORMICA_GITHUB_URL, value: "${MOCK_GITHUB}" }`;
  const git = `            - { name: FORMICA_GIT_URL, value: "${MOCK_GITHUB}" }`;
  if (!text.includes(api) || !text.includes(git)) throw new Error("credential-proxy/proxy.yaml no longer points at the mock GitHub; update useRealGitHub");
  const noProxy = [".amazonaws.com", ".api.aws", ".svc", ".cluster.local", "localhost", "127.0.0.1", "169.254.170.23", table.KUBE_API_IP].join(",");
  const proxy = "http://formica-github-proxy.formica-github-proxy.svc:3128";
  writeFileSync(path, `${text
    .replace(api, [
      '            - { name: FORMICA_GITHUB_URL, value: "https://api.github.com" }',
      `            - { name: HTTPS_PROXY, value: "${proxy}" }`,
      `            - { name: NO_PROXY, value: "${noProxy}" }`,
      '            - { name: NODE_USE_ENV_PROXY, value: "1" }',
      // App が owner のすべてのリポジトリに入れられていても、installation の token は formica が働くリポジトリにだけ届かせる。
      ...(repositories.length === 0 ? [] : [`            - { name: FORMICA_GITHUB_REPOSITORIES, value: "${repositories.join(",")}" }`]),
    ].join("\n"))
    .replace(git, '            - { name: FORMICA_GIT_URL, value: "https://github.com" }')}---
# 本物の GitHub に出るのは認証の proxy だけで、GitHub の名前だけを通す egress の proxy を通る。
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: formica-credentials-egress
  namespace: formica
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: formica-credentials
  policyTypes: [Egress]
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: formica-github-proxy
      ports:
        - { protocol: TCP, port: 3128 }
`);
  const kustomization = join(outDir, "kustomization.yaml");
  writeFileSync(kustomization, readFileSync(kustomization, "utf8").replace(/^resources:\n/m, "resources:\n  - github-proxy/proxy.yaml\n"));
  // すべての役割で一つの App を使うときは、どの役割の login もその App の bot にする。役割の区別は、認証の proxy が名乗った
  // 役割ごとに、書いてよい合図と印とレビューと push を確かめて守る。
  if (app !== undefined) {
    const defaults = join(outDir, "agents/role-defaults.yaml");
    const name = table.NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    writeFileSync(defaults, readFileSync(defaults, "utf8").replace(new RegExp(`${name}-[a-z]+\\[bot\\]`, "g"), `${app}[bot]`));
  }
}

/** 止めてよい役割。仕事の流れの中心の役割を止めると Inner Loop が回らないので、改善のループの役割と secretary だけに限る。 */
export const OPTIONAL_ROLES = ["meta", "outer", "secretary"];

/**
 * instance の disabledRoles に書いた役割の Agent を manifest から外す。operator は Agent の無い役割の Deployment も ScaledObject も
 * 作らないので、その役割は動かない。Harness Improvement Loop を止めて、人が formica の動きを見ながら直すときに使う。
 */
export function disableRoles(outDir, roles) {
  const list = roles ?? [];
  for (const role of list) if (!OPTIONAL_ROLES.includes(role)) throw new Error(`disabledRoles may name only ${OPTIONAL_ROLES.join(" and ")}, not ${role}`);
  if (list.length === 0) return [];
  const path = join(outDir, "agents/agents.yaml");
  const docs = readFileSync(path, "utf8").split(/\n---\n/);
  const kept = docs.filter((doc) => !list.some((role) => new RegExp(`^kind: Agent$[\\s\\S]*^ {2}role: ${role}$`, "m").test(doc)));
  writeFileSync(path, kept.join("\n---\n"));
  // dispatcher も外した役割の worker を起こさない。起こすと、Temporal の namespace に名乗れずに試し直し続ける。
  const dispatcher = join(outDir, "dispatcher/dispatcher.yaml");
  const text = readFileSync(dispatcher, "utf8");
  const line = /(- \{ name: FORMICA_DISPATCH_ROLES, value: ")([a-z,]+)(" \})/;
  if (!line.test(text)) throw new Error("dispatcher.yaml no longer lists FORMICA_DISPATCH_ROLES; update disableRoles");
  writeFileSync(dispatcher, text.replace(line, (_, head, roles, tail) => `${head}${roles.split(",").filter((r) => !list.includes(r)).join(",")}${tail}`));
  return list;
}

/**
 * secretary と話す人の ServiceAccount と、その token を作れる人を決める RBAC を作る。CLI はこの ServiceAccount の、audience が
 * formica-secretary の token で名乗る。名前は formica-secretary-<小文字の login>。
 *
 * token を作れるのは、Kubernetes の group formica-secretary:<小文字の login> にいる人だけにする。運用者は EKS の access entry の
 * kubernetesGroups で、その人の IAM の principal をこの group に結び付ける。Role はその人の ServiceAccount の token を作ることと、
 * kubectl port-forward deploy/formica-secretary に要る、Deployment と Pod を読むことと port-forward だけを許す。ほかの人に
 * namespace のどの ServiceAccount の token も作れる権限を渡すと、その人はだれの名でも secretary と話せる。docs/secretary.md。
 */
export function addSecretaryAccounts(outDir, people) {
  const list = people ?? [];
  for (const login of list) if (typeof login !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(login)) throw new Error(`secretaryPeople must be GitHub logins, not ${login}`);
  if (new Set(list.map((login) => login.toLowerCase())).size !== list.length) throw new Error("secretaryPeople names someone twice");
  if (list.length === 0) return [];
  const docs = list.flatMap((login) => {
    const lc = login.toLowerCase();
    const name = `formica-secretary-${lc}`;
    return [
      `apiVersion: v1\nkind: ServiceAccount\nmetadata:\n  name: ${name}\n  namespace: formica\n  labels:\n    formica.dev/secretary-person: "${lc}"\n# token を作るためだけの ServiceAccount。Pod には使わない。\nautomountServiceAccountToken: false\n`,
      `# ${login} が自分の ServiceAccount の token を作り、secretary の Pod に port-forward するための権限。\napiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata:\n  name: ${name}\n  namespace: formica\n  labels:\n    formica.dev/secretary-person: "${lc}"\nrules:\n  - apiGroups: [""]\n    resources: ["serviceaccounts/token"]\n    resourceNames: ["${name}"]\n    verbs: ["create"]\n  - apiGroups: ["apps"]\n    resources: ["deployments"]\n    resourceNames: ["formica-secretary"]\n    verbs: ["get"]\n  - apiGroups: [""]\n    resources: ["pods"]\n    verbs: ["get", "list"]\n  - apiGroups: [""]\n    resources: ["pods/portforward"]\n    verbs: ["create"]\n`,
      `apiVersion: rbac.authorization.k8s.io/v1\nkind: RoleBinding\nmetadata:\n  name: ${name}\n  namespace: formica\n  labels:\n    formica.dev/secretary-person: "${lc}"\nroleRef:\n  apiGroup: rbac.authorization.k8s.io\n  kind: Role\n  name: ${name}\nsubjects:\n  - apiGroup: rbac.authorization.k8s.io\n    kind: Group\n    name: formica-secretary:${lc}\n`,
    ];
  });
  writeFileSync(join(outDir, "secretary/people.yaml"), docs.join("---\n"));
  const kustomization = join(outDir, "kustomization.yaml");
  writeFileSync(kustomization, readFileSync(kustomization, "utf8").replace("  - secretary/secretary.yaml\n", "  - secretary/secretary.yaml\n  - secretary/people.yaml\n"));
  return list;
}

/**
 * instance の設定から、外す役割を決める。secretaryPeople が無いか空なら、話せる人がいないので secretary も外す。Pod は 0 に
 * しない役割なので、残すと誰も話さない Pod が動き続ける。
 */
export function rolesToDisable(instance) {
  const roles = [...(instance.disabledRoles ?? [])];
  if ((instance.secretaryPeople ?? []).length === 0 && !roles.includes("secretary")) roles.push("secretary");
  return roles;
}

/** 外した secretary の、TokenReview の権限も manifest から外す。 */
export function dropSecretary(outDir) {
  const kustomization = join(outDir, "kustomization.yaml");
  writeFileSync(kustomization, readFileSync(kustomization, "utf8").replace("  - secretary/secretary.yaml\n", ""));
}

// 同じファイルを symlink 越しに呼んでも動くよう、実際の path で比べる。
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [outputsPath, instancePath, outDir, rulesPath] = process.argv.slice(2);
  const instance = JSON.parse(readFileSync(instancePath, "utf8"));
  const rules = rulesPath === undefined ? undefined : JSON.parse(readFileSync(rulesPath, "utf8"));
  const table = values(JSON.parse(readFileSync(outputsPath, "utf8")), instance, rules);
  const deploy = join(dirname(fileURLToPath(import.meta.url)), "../../deploy");
  process.stdout.write(`${render(deploy, table, outDir)} files\n`);
  const pools = addPools(outDir, instance.pools, rules);
  if (pools.length > 0) process.stdout.write(`${pools.length} pool manifests\n`);
  if (instance.github === "real") useRealGitHub(outDir, table, instance.githubApp, instance.githubRepositories);
  else if (instance.githubApp !== undefined) throw new Error("githubApp needs github set to real; the mock gives every role its own App");
  if (instance.github !== undefined && instance.github !== "mock" && instance.github !== "real") throw new Error(`github must be mock or real, not ${instance.github}`);
  const disabled = disableRoles(outDir, rolesToDisable(instance));
  if (disabled.length > 0) process.stdout.write(`disabled ${disabled.join(", ")}\n`);
  if (disabled.includes("secretary")) dropSecretary(outDir);
  else addSecretaryAccounts(outDir, instance.secretaryPeople);
}
