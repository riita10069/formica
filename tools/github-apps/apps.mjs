#!/usr/bin/env node
// 役割ごとの GitHub App を、GitHub の App manifest の流れで作るための道具。
//
//   node tools/github-apps/apps.mjs page <name> <owner/repo> <webhook の URL>   役割ごとの App を作る page を data: の URL で書き出す
//   node tools/github-apps/apps.mjs convert <name> <役割> <code>                 GitHub が返した code を App の鍵に替え、Secrets Manager に置く
//   node tools/github-apps/apps.mjs page-one <name> <owner/repo> <webhook の URL> すべての役割で一つの App を作る page を書き出す
//   node tools/github-apps/apps.mjs convert-one <name> <code>                    一つの App の鍵を、すべての役割の秘密に置く
//
// 一つの App にすると、GitHub の上ではどの役割も同じ App として書く。役割の区別は、認証の proxy が名乗った役割ごとに、書いて
// よい合図のラベル、印のコメント、レビュー、status、push の branch を確かめて守る。
//
// page の URL をブラウザの address bar に貼ると、役割ごとの「Create」のボタンが並ぶ。押すと GitHub が App を作り、
// redirect 先の URL の ?code= に一時間だけ効く code を付けて戻る。convert はその code を App の ID と秘密鍵と
// webhook の秘密に替え、${name}/github-<役割> と ${name}/webhooks に書く。秘密鍵も webhook の秘密も画面には出さない。
// 権限は docs/trust.md と docs/getting-started.md の表に合わせる。webhook は triage の App にだけ付け、同じ出来事を二度受けない。
/* global fetch */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const READ = { metadata: "read", contents: "read", issues: "read", pull_requests: "read", checks: "read", statuses: "read" };

export const APPS = {
  triage: { ...READ, issues: "write" },
  pm: { ...READ, issues: "write" },
  planner: { ...READ, issues: "write" },
  qa: { ...READ, issues: "write" },
  builder: { ...READ, contents: "write", pull_requests: "write", issues: "write" },
  judge: { ...READ, pull_requests: "write", statuses: "write" },
  outer: { ...READ, issues: "write" },
};

const EVENTS = ["issues", "issue_comment", "pull_request", "pull_request_review", "check_suite"];

export function manifest(name, role, repo, webhook) {
  const hooks = role === "triage";
  return {
    name: `${name}-${role}`,
    url: `https://github.com/${repo}`,
    description: `formica's ${role}. An agent that works on ${repo} as a colleague.`,
    public: false,
    redirect_url: `https://github.com/${repo}`,
    hook_attributes: { url: webhook, active: hooks },
    default_permissions: APPS[role],
    default_events: hooks ? EVENTS : [],
  };
}

/** すべての役割を一つで受け持つ App の権限。役割ごとの App の権限を合わせたもの。 */
export const ONE = Object.fromEntries(
  Object.keys(READ).map((key) => [key, Object.values(APPS).some((p) => p[key] === "write") ? "write" : "read"]),
);

export function oneManifest(name, repo, webhook) {
  return {
    name,
    url: `https://github.com/${repo}`,
    description: `formica. A colony of agents that works on ${repo} as colleagues.`,
    public: false,
    redirect_url: `https://github.com/${repo}`,
    hook_attributes: { url: webhook, active: true },
    default_permissions: ONE,
    default_events: EVENTS,
  };
}

function formPage(title, forms) {
  const html = `<!doctype html><meta charset="utf-8"><title>${title}</title>`
    + `<body style="font:16px system-ui;margin:40px;display:grid;gap:12px;max-width:480px">`
    + `<h1>${title}</h1><p>Press the button, then copy the code= value from the page GitHub sends you back to.</p>${forms.join("")}</body>`;
  return `data:text/html;base64,${Buffer.from(html).toString("base64")}`;
}

const form = (state, manifest, label) => {
  const json = JSON.stringify(manifest).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return `<form action="https://github.com/settings/apps/new?state=${state}" method="post" target="_blank"><input type="hidden" name="manifest" value="${json}"><button>${label}</button></form>`;
};

export function pageOne(name, repo, webhook) {
  return formPage(`formica GitHub App for ${repo}`, [form("one", oneManifest(name, repo, webhook), `Create ${name}`)]);
}

export function page(name, repo, webhook) {
  const forms = Object.keys(APPS).map((role) => {
    const json = JSON.stringify(manifest(name, role, repo, webhook)).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    return `<form action="https://github.com/settings/apps/new?state=${role}" method="post" target="_blank">`
      + `<input type="hidden" name="manifest" value="${json}"><button>Create ${name}-${role}</button></form>`;
  });
  const html = `<!doctype html><meta charset="utf-8"><title>formica GitHub Apps</title>`
    + `<body style="font:16px system-ui;margin:40px;display:grid;gap:12px;max-width:480px">`
    + `<h1>formica GitHub Apps for ${repo}</h1><p>Press each button, then copy the code= value from the page GitHub sends you back to.</p>${forms.join("")}</body>`;
  return `data:text/html;base64,${Buffer.from(html).toString("base64")}`;
}

function aws(args, input) {
  return execFileSync("aws", ["--region", process.env.AWS_REGION ?? "ap-northeast-1", ...args], { input, encoding: "utf8", stdio: [input === undefined ? "ignore" : "pipe", "pipe", "inherit"] });
}

function put(secretId, values) {
  const current = (() => {
    try {
      return JSON.parse(aws(["secretsmanager", "get-secret-value", "--secret-id", secretId, "--query", "SecretString", "--output", "text"]));
    } catch {
      return {};
    }
  })();
  // 値は引数に載せず、標準入力から読ませる。
  aws(["secretsmanager", "put-secret-value", "--secret-id", secretId, "--secret-string", "file:///dev/stdin"], JSON.stringify({ ...current, ...values }));
}

async function exchange(code) {
  if (!/^[0-9a-f]{20,64}$/i.test(code)) throw new Error("the code is the hex value after ?code= in the URL GitHub sent you to");
  const response = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, { method: "POST", headers: { accept: "application/vnd.github+json" } });
  if (!response.ok) throw new Error(`GitHub refused the code (${response.status}); codes last one hour and work once`);
  const app = await response.json();
  // code は一度しか使えず、秘密鍵はこの答えにしか無い。Secrets Manager に置く前に落ちても失わないよう、先に手元に 0600 で残す。
  const keep = join(homedir(), ".cache", `github-app-${app.id}.json`);
  mkdirSync(dirname(keep), { recursive: true });
  writeFileSync(keep, JSON.stringify({ id: app.id, slug: app.slug, pem: app.pem, webhook_secret: app.webhook_secret }), { mode: 0o600 });
  process.stderr.write(`kept the App's keys in ${keep} until they are stored; remove it after\n`);
  return app;
}

/** 手元に残した App の鍵から置き直す。Secrets Manager に置くところで落ちたときに使う。 */
async function storeKept(name, file) {
  const app = JSON.parse(readFileSync(file, "utf8"));
  for (const role of Object.keys(APPS)) put(`${name}/github-${role}`, { "app-id": String(app.id), "app-private-key": app.pem });
  if (typeof app.webhook_secret === "string" && app.webhook_secret !== "") put(`${name}/webhooks`, { github: app.webhook_secret });
  process.stdout.write(`${app.slug} (id ${app.id}) is stored for every role.\n`);
}

async function convertOne(name, code) {
  const app = await exchange(code);
  for (const role of Object.keys(APPS)) put(`${name}/github-${role}`, { "app-id": String(app.id), "app-private-key": app.pem });
  if (typeof app.webhook_secret === "string" && app.webhook_secret !== "") put(`${name}/webhooks`, { github: app.webhook_secret });
  process.stdout.write(`${app.slug} (id ${app.id}) is stored for every role. Install it: https://github.com/apps/${app.slug}/installations/new\nlogin: ${app.slug}[bot]\n`);
}

async function convert(name, role, code) {
  if (!(role in APPS)) throw new Error(`unknown role ${role}`);
  const app = await exchange(code);
  put(`${name}/github-${role}`, { "app-id": String(app.id), "app-private-key": app.pem });
  if (role === "triage" && typeof app.webhook_secret === "string" && app.webhook_secret !== "") put(`${name}/webhooks`, { github: app.webhook_secret });
  process.stdout.write(`${app.slug} (id ${app.id}) is stored in ${name}/github-${role}. Install it: https://github.com/apps/${app.slug}/installations/new\n`);
}

const [verb, ...rest] = process.argv.slice(2);
if (verb === "page") process.stdout.write(`${page(rest[0], rest[1], rest[2])}\n`);
else if (verb === "convert") await convert(rest[0], rest[1], rest[2]);
else if (verb === "page-one") process.stdout.write(`${pageOne(rest[0], rest[1], rest[2])}\n`);
else if (verb === "convert-one") await convertOne(rest[0], rest[1]);
else if (verb === "store-kept") await storeKept(rest[0], rest[1]);
else if (verb !== undefined) throw new Error("usage: apps.mjs page|page-one <name> <owner/repo> <webhook url> | convert <name> <role> <code> | convert-one <name> <code>");
