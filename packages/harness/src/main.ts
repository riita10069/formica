// formica の process の入口。役割の worker、connector、ベンチマークと再生の Job、読み取り専用の観察を起動する。
import { awsObserve } from "./observe.ts";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { S3Client } from "@aws-sdk/client-s3";
import { SQSClient } from "@aws-sdk/client-sqs";
import { checkFixedLayer } from "./fixed-check.ts";
import { AgentCoreBrowserFetcher, AgentCoreWebSearch, DirectoryObjectStore, EventBridgeSqsBus, NatsJetStreamBus, S3ObjectStore, SqsAlarmSource } from "@formica/adapters";
import { AlarmQueuePoller, Connector, GitHubClient, OutlookDeltaPoller, SlackClient, SlackSocketMode, slackBody, startWebhookServer } from "@formica/connectors";
import { fetchRefusal, FileSecretSource, fixedLayerVersion, modelLimitsFor, parseFixedLayerRules, PrefixedObjectStore, textOf, type Bus, type FormicaEvent, type FixedLayerRules, type ObjectStore, type Role } from "@formica/core";
import { loadPolicySchema, TrustPolicy, type ToolDescriptor } from "@formica/policy";
import { AgentSandboxProvider, auditToStdout, kubeObjects, LocalDaemonProvider, ScopedSandboxProvider, type SandboxProvider } from "@formica/sandbox";
import { createPool, createSchemaExclusively, dropEvaluationSchema, grantCandidate, PostgresConfigRegistry, waitForSchema, PostgresAuditLog, PostgresGrantStore, PostgresSessionDirectory } from "@formica/storage-postgres";
import { TOOL_CATALOG } from "./catalog.ts";
import { loadSkills } from "./skills.ts";
import { denylistRefusals, flag, parseAgentConfig, parseProcessConfig, parseRequiredStatuses, parseSandboxImages, parseServeConfig, parseStoreLocation, type ProcessConfig, type StoreLocation, verifiedDatabaseUrl } from "./config.ts";
import { OpaAdoption } from "./loops/adoption.ts";
import { BedrockInvocationLogMeter, meteredCost, parsePrices } from "./loops/usage-meter.ts";
import { checkSchemaVersion, clearRun, markRunFailed, readRunReport, REPORTED, spendWatch, stopReason, watchStopMark } from "./loops/run-marks.ts";
import { releaseRunnerSandboxes } from "./loops/sandbox-cleanup.ts";
import { runBenchmark, runReplay } from "./loops/benchmark.ts";
import { readSession } from "./loops/costs.ts";
import { JobEvaluations, plantedIn, SnapshotConfigs, type ConfigSnapshot } from "./loops/evaluation.ts";
import { KubeJobRunner } from "./loops/jobs.ts";
import { prepareCandidate } from "./loops/candidate.ts";
import { decideMeta, decideOuter, regressionsRunBy, reportScorerStatus, runScorer, type RunnerReport } from "./loops/scorer.ts";
import { startFormica } from "./runtime.ts";
import { healthzOf, markReady, waitForDependencies, watchReadiness, type Dependency } from "./readiness.ts";
import { sessionGitRemote, sessionHeaders } from "./session-scope.ts";
import { createMcpExtension } from "./extensions/mcp.ts";
import { droppedDeclarations, unsupportedExtensions } from "./roles/common.ts";
import { CREDENTIAL_PROXY_AUDIENCE, startCredentialProxy } from "./credential-proxy.ts";
import { proxyFetch, startMcpProxy, TokenReviewVerifier, type ProxiedServer } from "./mcp-proxy.ts";
import { startWebProxy, WEB_PROXY_AUDIENCE, WebProxyClient } from "./web-proxy.ts";
import { MockGitHub, MockOutlook, MockSentry, MockSlack } from "@formica/mocks";
import { StreamableHttpTransport } from "@earendil-works/pi-mcp";

const log = (message: string, fields?: Record<string, unknown>) =>
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), message, ...fields })}\n`);

function store(location: StoreLocation): ObjectStore {
  return location.kind === "s3" ? new S3ObjectStore({ s3: new S3Client({}), bucket: location.bucket, prefix: location.prefix }) : new DirectoryObjectStore(location.dir);
}

/**
 * 固定層の規則と信頼ポリシーを読む。人間が terraform apply で固定層を書き換えたら、次の読み直しから効く。
 * 読み直しに失敗したときは前の値を使い続け、壊れた固定層で権限が緩むことはない。
 */
async function fixedLayer(fixed: ObjectStore, tools: readonly ToolDescriptor[]) {
  const schema = await loadPolicySchema();
  let rules: FixedLayerRules | undefined;
  let policy: TrustPolicy | undefined;
  let version: string | undefined;
  const load = async () => {
    const rulesText = textOf(await fixed.get("rules.json")) ?? "";
    const nextRules = parseFixedLayerRules(rulesText);
    const policies = textOf(await fixed.get("policy/trust.cedar")) ?? "";
    const nextPolicy = TrustPolicy.load({ policies, schema, rules: nextRules, tools });
    // 読んだ規則と信頼ポリシーの中身から版を決める。session と監査の記録は、この版でどの決まりの下で動いたかに辿れる。
    const nextVersion = fixedLayerVersion(rulesText, policies);
    if (version !== undefined && nextVersion !== version) log("the fixed layer changed", { from: version, to: nextVersion });
    rules = nextRules;
    policy = nextPolicy;
    version = nextVersion;
  };
  await load();
  setInterval(() => void load().catch((error: unknown) => log("could not reload the fixed layer", { error: String(error) })), 60_000).unref();
  return { rules: () => rules!, policy: () => policy!, version: () => version! };
}

function bus(config: ProcessConfig): Promise<Bus> | undefined {
  const location = config.bus;
  if (location.kind === "eventbridge") {
    return Promise.resolve(
      new EventBridgeSqsBus({
        eventBridge: new EventBridgeClient({}),
        sqs: new SQSClient({}),
        eventBusName: location.eventBusName,
        queueUrl: location.queueUrl,
        ...(location.replay === undefined ? {} : { replay: location.replay }),
      }),
    );
  }
  if (location.kind === "nats") return NatsJetStreamBus.open({ servers: location.servers, stream: location.stream, durable: "inbox" });
  return undefined;
}

/**
 * mock を一つ動かす。どの mock も formica が使う API の範囲だけを本物と同じ形で返し、ClusterIP の Service の外には出さない。
 * トークンは Secret から読み、空のトークンでは誰も通さない。
 */
async function runMock(name: string, secrets: FileSecretSource, host: string, port: number): Promise<void> {
  const secret = (key: string) => secrets.get(key).catch(() => "");
  if (name === "github") {
    const github = new MockGitHub({
      token: await secret("github-token"),
      adminToken: await secret("mock-admin-token"),
      webhookSecret: await secret("github-webhook-secret"),
      appLogin: process.env.FORMICA_APP_LOGIN ?? "formica[bot]",
      // 役割ごとの App のトークンと login。本物と同じく、どの役割が書いたかを login で返す。
      apps: JSON.parse((await secret("github-apps")) || "{}") as Record<string, string>,
      // 本物の ruleset と同じく、製品の PR は judge の approve を、formica のリポジトリの PR は採点する Job の status を待つ。
      // approve はリポジトリごとで、* はほかのすべて。formica のリポジトリは空にして、judge の approve を待たせない。
      requiredApprovers: parseRequiredStatuses(process.env.FORMICA_MOCK_REQUIRED_APPROVERS ?? "", true),
      requiredStatuses: parseRequiredStatuses(process.env.FORMICA_MOCK_REQUIRED_STATUSES ?? ""),
      // formica/ の branch に push してよい App。製品のリポジトリは builder、formica のリポジトリは Meta の App だけ。
      ...(process.env.FORMICA_MOCK_PUSHERS === undefined ? {} : { pushers: parseRequiredStatuses(process.env.FORMICA_MOCK_PUSHERS) }),
      statusWriters: Object.fromEntries(Object.entries(parseRequiredStatuses(process.env.FORMICA_MOCK_STATUS_WRITERS ?? "")).map(([context, logins]) => [context, logins[0]!])),
      ...(process.env.FORMICA_WEBHOOK_URL === undefined ? {} : { webhookUrl: `${process.env.FORMICA_WEBHOOK_URL}/webhooks/github` }),
      ...(process.env.FORMICA_MOCK_STATE_DIR === undefined || process.env.FORMICA_MOCK_STATE_DIR === "" ? {} : { stateDir: process.env.FORMICA_MOCK_STATE_DIR }),
    });
    for (const seed of (process.env.FORMICA_MOCK_REPOS ?? "").split(",").filter((s) => s !== "")) {
      const [repo, dir] = seed.split("=");
      if (repo !== undefined && dir !== undefined) github.createRepo(repo, dir);
    }
    await github.listen(port, host);
    // Pod が止められるときは、まだ書いていない状態を書いてから終わる。
    process.once("SIGTERM", () => void github.close().finally(() => process.exit(0)));
  } else if (name === "slack") {
    await new MockSlack({ botToken: await secret("slack-bot-token"), appToken: await secret("slack-app-token"), adminToken: await secret("mock-admin-token"), botUserId: process.env.FORMICA_SLACK_BOT_USER ?? "UFORMICA" }).listen(port, host);
  } else if (name === "sentry") {
    await new MockSentry({
      clientSecret: await secret("sentry-client-secret"),
      adminToken: await secret("mock-admin-token"),
      ...(process.env.FORMICA_WEBHOOK_URL === undefined ? {} : { webhookUrl: `${process.env.FORMICA_WEBHOOK_URL}/webhooks/sentry` }),
    }).listen(port, host);
  } else if (name === "outlook") {
    await new MockOutlook({ token: await secret("graph-token"), adminToken: await secret("mock-admin-token") }).listen(port, host);
  } else {
    throw new Error(`Unknown mock ${name}`);
  }
  log("mock started", { name, host, port });
}

/** 採点する側が始めた再生の名前を待つ。 */
async function replayName(run: ObjectStore, timeoutMs = 30 * 60 * 1000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = textOf(await run.get("replay.json"));
    if (text !== undefined) return (JSON.parse(text) as { name: string }).name;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error("the scorer did not start the replay");
}

/** 評価の一回で使う設定。始めた側が評価の置き場に写したものを読む。 */
async function runConfigs(run: ObjectStore): Promise<SnapshotConfigs> {
  const text = textOf(await run.get("configs.json"));
  if (text === undefined) throw new Error("the evaluation has no configs.json");
  return new SnapshotConfigs(JSON.parse(text) as ConfigSnapshot);
}

/** 重い sandbox の provider。本番では Agent Sandbox で、手元ではこの process の中の daemon。 */
function sandboxProvider(config: ProcessConfig): Promise<SandboxProvider> {
  return Promise.resolve(
    config.sandbox.kind === "agent-sandbox"
      ? new AgentSandboxProvider({
          api: kubeObjects(config.sandbox.namespace),
          namespace: config.sandbox.namespace,
          daemonPath: "/usr/local/bin/sandboxd",
          workdir: "/workspace",
          container: "sandbox",
        })
      : config.sandbox.kind === "local"
        ? new LocalDaemonProvider()
        : {
            claim: () => Promise.reject(new Error("This role has no heavy sandbox; set FORMICA_SANDBOX to use one")),
            pause: () => Promise.resolve(),
            release: () => Promise.resolve(),
          },
  );
}

/**
 * 役割が GitHub と Slack に名乗る token。認証の proxy を通すときは、proxy 専用の audience の projected ServiceAccount token を
 * その都度読む。kubelet が入れ替えるので、読んだ値を持ち続けない。proxy を通さない手元の起動だけ、Secret の token を使う。
 */
function roleCredential(secrets: FileSecretSource, name: string): () => Promise<string> {
  const file = process.env.FORMICA_CREDENTIAL_TOKEN_FILE;
  if (file !== undefined && file !== "") return () => Promise.resolve(readFileSync(file, "utf8").trim());
  return () => secrets.get(name);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // mock と MCP の proxy は session も store も使わないので、データベースの設定を求めずに起動する。
  if (argv[0] === "mock" || argv[0] === "mcp-proxy") {
    const serve = parseServeConfig(process.env);
    const serveSecrets = new FileSecretSource(serve.secretsDir);
    if (argv[0] === "mock") return runMock(argv[1] ?? "", serveSecrets, serve.bindHost, serve.port);
    const servers = JSON.parse(readFileSync(process.env.FORMICA_MCP_PROXY_FILE ?? "/etc/formica/mcp-proxy.json", "utf8")) as ProxiedServer[];
    await startMcpProxy({ servers, secrets: serveSecrets, verifier: new TokenReviewVerifier(), port: serve.port, host: serve.bindHost, log });
    log("mcp proxy started", { servers: servers.map((s) => s.name) });
    return;
  }
  if (argv[0] === "credential-proxy") {
    // 役割の GitHub App と Slack の bot の秘密を持ち、役割の代わりに名乗る。役割ごとの秘密は FORMICA_SECRETS_DIR/<役割>/ にある。
    const serve = parseServeConfig(process.env);
    const env = (name: string) => (process.env[name] === undefined || process.env[name] === "" ? undefined : process.env[name]);
    const upstreams = { ...(env("FORMICA_GITHUB_URL") === undefined ? {} : { github: env("FORMICA_GITHUB_URL")! }), ...(env("FORMICA_GIT_URL") === undefined ? {} : { git: env("FORMICA_GIT_URL")! }), ...(env("FORMICA_SLACK_URL") === undefined ? {} : { slack: env("FORMICA_SLACK_URL")! }) };
    // 停止スイッチは harness と同じ固定層から、同じ読み方で読む。読めなければ起動しない。
    const layer = env("FORMICA_FIXED") === undefined ? undefined : await fixedLayer(store(parseStoreLocation(env("FORMICA_FIXED")!)), TOOL_CATALOG);
    // 監査の記録と push の許しと取り消しは、役割と同じ schema の表にある。データベースを渡さない手元の起動だけ、確かめずに動く。
    const databaseUrl = env("DATABASE_URL") ?? (env("DATABASE_URL_FILE") === undefined ? undefined : readFileSync(env("DATABASE_URL_FILE")!, "utf8").trim());
    const schema = env("FORMICA_SCHEMA") ?? "formica";
    const proxyPool = databaseUrl === undefined ? undefined : createPool({ connectionString: verifiedDatabaseUrl(databaseUrl), max: 10 });
    if (layer === undefined) log("the credential proxy runs without the fixed layer; the stop switch is not checked here");
    if (proxyPool === undefined) log("the credential proxy runs without the database; writes are not audited and pushes are not checked against grants");
    await startCredentialProxy({
      upstreams,
      secrets: (role) => new FileSecretSource(join(serve.secretsDir, role)),
      verifier: new TokenReviewVerifier(undefined, CREDENTIAL_PROXY_AUDIENCE),
      port: serve.port,
      host: serve.bindHost,
      ...(env("FORMICA_ROLE_NAMESPACE") === undefined ? {} : { namespace: env("FORMICA_ROLE_NAMESPACE")! }),
      ...(env("FORMICA_GITHUB_REPOSITORIES") === undefined ? {} : { repositories: env("FORMICA_GITHUB_REPOSITORIES")!.split(",").map((r) => r.trim()).filter((r) => r !== "") }),
      ...(layer === undefined ? {} : { rules: layer.rules, policyVersion: layer.version }),
      ...(proxyPool === undefined ? {} : { audit: new PostgresAuditLog(proxyPool, schema), grants: new PostgresGrantStore(proxyPool, schema) }),
      log,
    });
    log("credential proxy started", { upstreams: Object.keys(upstreams), fixedLayer: layer !== undefined, database: proxyPool !== undefined });
    return;
  }
  if (argv[0] === "web-proxy") {
    // AgentCore の検索とブラウザを呼ぶ権限は、この process の role だけが持つ。読んでよいサイトは固定層から読み、ここで確かめる。
    const serve = parseServeConfig(process.env);
    const region = process.env.FORMICA_AGENTCORE_REGION;
    if (region === undefined || region === "") throw new Error("web-proxy needs FORMICA_AGENTCORE_REGION");
    const layer = await fixedLayer(store(parseStoreLocation(process.env.FORMICA_FIXED ?? "")), TOOL_CATALOG);
    const callers = (process.env.FORMICA_WEB_CALLERS ?? "").split(",").map((c) => c.trim()).filter((c) => c !== "");
    await startWebProxy({
      search: new AgentCoreWebSearch({ region }),
      fetch: new AgentCoreBrowserFetcher({ region, check: (url) => fetchRefusal(url, layer.rules().web?.fetchDomains ?? []) }),
      rules: layer.rules,
      verifier: new TokenReviewVerifier(undefined, WEB_PROXY_AUDIENCE),
      callers,
      port: serve.port,
      host: serve.bindHost,
      log,
    });
    log("web proxy started", { callers });
    return;
  }
  if (argv[0] === "ops") {
    // 運用者の操作。役割の namespace の session を探し、止め、続け、終わらせ、まとめて操作し、落ちたところを追い、やり直す。
    // 使い方: ops <search|pause|resume|stop|cancel|batch|failures|reset|stuck> --role <役割> [--session <ID>] [--state <状態>]
    //   [--repo <owner/repo>] [--status <Running|Failed|...>] [--operation <pause|resume|stop|cancel|terminate>] [--reason <理由>] [--event <ID>]
    const flags = new Map<string, string>();
    for (let i = 2; i < argv.length; i += 2) flags.set(argv[i]!.replace(/^--/, ""), argv[i + 1] ?? "");
    const role = flags.get("role");
    if (role === undefined) throw new Error("ops needs --role");
    const { Client, Connection } = await import("@temporalio/client");
    const { namespaceOf, SessionOps } = await import("@formica/orchestration");
    const tokenFile = process.env.FORMICA_TEMPORAL_TOKEN_FILE;
    const connection = await Connection.connect({ address: process.env.FORMICA_TEMPORAL_ADDRESS ?? "127.0.0.1:7233", ...(tokenFile === undefined ? {} : { apiKey: readFileSync(tokenFile, "utf8").trim(), tls: false }) });
    const ops = new SessionOps(new Client({ connection, namespace: namespaceOf(role, process.env.FORMICA_TEMPORAL_NAMESPACE_PREFIX) }));
    const session = () => flags.get("session") ?? (() => { throw new Error("this operation needs --session"); })();
    const reason = flags.get("reason") ?? "an operator asked for it";
    const query = { role, ...(flags.has("state") ? { state: flags.get("state") as never } : {}), ...(flags.has("repo") ? { repo: flags.get("repo")! } : {}), ...(flags.has("status") ? { status: flags.get("status")! } : {}) };
    const verb = argv[1];
    const out =
      verb === "search" ? await ops.search(query)
      : verb === "pause" ? await ops.pause(session(), reason)
      : verb === "resume" ? await ops.resume(session())
      : verb === "stop" ? await ops.stop(session(), reason)
      : verb === "cancel" ? await ops.cancel(session())
      : verb === "batch" ? { jobId: await ops.batch(query, (flags.get("operation") ?? "stop") as never, reason) }
      : verb === "failures" ? await ops.failures(session())
      : verb === "reset" ? { runId: await ops.reset(session(), reason, flags.has("event") ? Number(flags.get("event")) : undefined) }
      : verb === "stuck" ? await ops.stuck(query, Number(flags.get("threshold-seconds") ?? "600") * 1000)
      : (() => { throw new Error(`unknown ops verb ${verb ?? ""}`); })();
    process.stdout.write(`${JSON.stringify(out ?? { ok: true }, null, 2)}\n`);
    await connection.close();
    return;
  }
  // formica を別の Project に当てるための command。formica は clone も fork もせず、この版のイメージを使う。init は運用者の手元の instance の
  // ディレクトリと、固定層を持つ製品のリポジトリの .formica を書き出す。
  if (argv[0] === "init" || argv[0] === "refresh-scripts" || argv[0] === "render" || argv[0] === "validate-fixed-layer") {
    const flags = new Map<string, string>();
    const positional: string[] = [];
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg.startsWith("--")) flags.set(arg.slice(2), argv[++i] ?? "");
      else positional.push(arg);
    }
    if (argv[0] === "init") {
      // init <instance のディレクトリ> --products owner/repo,... --formica-repo owner/repo --org <製品の owner> [--product-dir <製品の checkout>]
      //      [--code-owner <@user か @org/team>] [--version <ref>] [--registry <置き場>] [--region] [--name]
      const { initInstance } = await import("./instance-init.ts");
      const written = initInstance({
        out: positional[0] ?? "/out",
        ...(flags.has("product-dir") ? { productDir: flags.get("product-dir")! } : {}),
        ...(flags.has("code-owner") ? { codeOwner: flags.get("code-owner")! } : {}),
        products: (flags.get("products") ?? "").split(",").map((p) => p.trim()).filter((p) => p !== ""),
        formicaRepo: flags.get("formica-repo") ?? "riita10069/formica",
        org: flags.get("org") ?? "",
        version: flags.get("version") ?? process.env.FORMICA_VERSION ?? "main",
        ...(flags.has("registry") ? { registry: flags.get("registry")! } : {}),
        ...(flags.has("region") ? { region: flags.get("region")! } : {}),
        ...(flags.has("name") ? { name: flags.get("name")! } : {}),
      });
      process.stdout.write(`${written.join("\n")}\n`);
      return;
    }
    if (argv[0] === "refresh-scripts") {
      // refresh-scripts <instance のディレクトリ>。版を上げるときに、導入の script をこの版のものに書き直す。
      const { refreshScripts } = await import("./instance-init.ts");
      process.stdout.write(`${refreshScripts({ out: positional[0] ?? "/out" }).join("\n")}\n`);
      return;
    }
    if (argv[0] === "render") {
      // render <terraform output -json の結果> <instance.json> <出力ディレクトリ>。この版の manifest を書き出す。
      const render = fileURLToPath(new URL("../../../tools/manifests/render.mjs", import.meta.url));
      const result = spawnSync(process.execPath, [render, ...positional], { stdio: "inherit" });
      process.exit(result.status ?? 1);
    }
    const { validateFixedLayer } = await import("./validate-fixed.ts");
    // --benchmark は、採点のベンチマークを持つ運用者の手元の instance のディレクトリ。渡したときだけベンチマークも確かめる。
    const problems = await validateFixedLayer(positional[0] ?? "/work", { formicaRepo: flags.get("formica-repo") ?? "riita10069/formica", ...(flags.has("benchmark") ? { benchmark: flags.get("benchmark")! } : {}) });
    for (const problem of problems) process.stderr.write(`${problem}\n`);
    process.exit(problems.length === 0 ? 0 : 1);
  }
  if (argv[0] === "check-fixed-layer") {
    // S3 に置く前の固定層を確かめる。データベースも AWS も使わない。--benchmark に運用者の手元の instance のディレクトリを渡せば、
    // 採点のベンチマークも確かめ、渡さなければ確かめない。
    const formicaRepo = flag(argv, "formica-repo");
    const benchmarkDir = flag(argv, "benchmark");
    const problems = await checkFixedLayer(new DirectoryObjectStore(argv[1] ?? ".formica"), {
      ...(formicaRepo === undefined ? {} : { formicaRepo }),
      benchmark: benchmarkDir === undefined ? "skip" : new DirectoryObjectStore(benchmarkDir),
    });
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exit(1);
    console.log("the fixed layer is ready");
    return;
  }
  if (argv[0] === "candidate") {
    // Meta が提案した commit の formica で、-- のあとの command を流す。依存は今のイメージのものを借りる。
    const split = argv.indexOf("--");
    const bundleKey = flag(argv, "bundle");
    const sha = flag(argv, "sha");
    if (split < 0 || bundleKey === undefined || sha === undefined) throw new Error("usage: candidate --bundle <key> --sha <sha> -- <command>");
    const dir = await prepareCandidate({
      objects: store(parseStoreLocation(process.env.FORMICA_OBJECTS ?? "")),
      bundleKey,
      sha,
      appDir: process.env.FORMICA_APP_DIR ?? "/app",
      workDir: process.env.TMPDIR ?? "/tmp",
    });
    const child = spawn(process.execPath, [`${dir}/packages/harness/src/main.ts`, ...argv.slice(split + 1)], { stdio: "inherit" });
    // 予算で止めるコードも候補のソースなので、候補は予算を無視できる。採点する Job が Bedrock の記録から使いすぎを見つけて
    // 止める印を置いたら、今のイメージのこの process が候補を止める。
    const run = flag(argv, "run");
    const runs = store(parseStoreLocation(process.env.FORMICA_OBJECTS ?? ""));
    const runStore = run === undefined ? undefined : new PrefixedObjectStore(runs, `evaluations/runs/${run}/`);
    let stoppedByMark = false;
    const unwatch =
      runStore === undefined
        ? undefined
        : watchStopMark(runStore, () => {
            stoppedByMark = true;
            child.kill("SIGKILL");
          });
    const code = await new Promise<number>((resolve) => child.on("exit", (c) => resolve(c ?? 1)));
    unwatch?.();
    // 採点する Job は報告を受け取るとすぐ止める印を置くので、報告を書いて後片付けをしている候補を止めることがある。印が報告を
    // 受け取ったためのものなら、失敗として扱わない。失敗にすると、採点する Job が採ると決めた候補も採られない。印は採点する Job
    // だけが書けるので、候補が理由を偽ることはできない。
    if (stoppedByMark && runStore !== undefined && (await stopReason(runStore)) === REPORTED) process.exit(0);
    if (code !== 0) await failRun(new Error(`the candidate exited with ${code}`));
    process.exit(code);
  }
  if (argv[0] === "respond") {
    // respond <session の ID> [--reason <理由>]。人が一つの session を始末する。push の許しを取り消し、認証の proxy にその session の
    // 要求を断らせ、session を止めて重い sandbox を消す。開いている PR には隔離の印を付けて閉じ、merge された PR と push した commit を
    // 出す。GitHub には人の token で名乗る。役割の App では隔離の印を付けられない。
    const sessionId = argv[1];
    if (sessionId === undefined || sessionId.startsWith("--")) throw new Error("usage: respond <session-id> [--reason <reason>]");
    const env = (name: string) => (process.env[name] === undefined || process.env[name] === "" ? undefined : process.env[name]);
    const databaseUrl = env("DATABASE_URL") ?? (env("DATABASE_URL_FILE") === undefined ? undefined : readFileSync(env("DATABASE_URL_FILE")!, "utf8").trim());
    if (databaseUrl === undefined) throw new Error("respond needs DATABASE_URL or DATABASE_URL_FILE");
    const schema = env("FORMICA_SCHEMA") ?? "formica";
    const respondPool = createPool({ connectionString: verifiedDatabaseUrl(databaseUrl), max: 4 });
    const { respond, respondGitHub } = await import("./respond.ts");
    const { claimName, CLAIM_GROUP } = await import("@formica/sandbox");
    const tokenFile = env("FORMICA_RESPOND_GITHUB_TOKEN_FILE");
    const githubToken = tokenFile === undefined ? env("GITHUB_TOKEN") : readFileSync(tokenFile, "utf8").trim();
    const temporalAddress = env("FORMICA_TEMPORAL_ADDRESS");
    const temporal = temporalAddress === undefined ? undefined : await (async () => {
      const { Client, Connection } = await import("@temporalio/client");
      const { namespaceOf, SessionOps } = await import("@formica/orchestration");
      const temporalToken = env("FORMICA_TEMPORAL_TOKEN_FILE");
      const connection = await Connection.connect({ address: temporalAddress, ...(temporalToken === undefined ? {} : { apiKey: readFileSync(temporalToken, "utf8").trim(), tls: false }) });
      return { connection, ops: (role: string) => new SessionOps(new Client({ connection, namespace: namespaceOf(role, env("FORMICA_TEMPORAL_NAMESPACE_PREFIX")) })) };
    })();
    // session の重い sandbox の claim は、session の ID から名前が決まる。役割ごとの sandbox の namespace を順に見る。
    const namespaces = (env("FORMICA_SANDBOX_NAMESPACES") ?? "formica-sandbox,formica-judge-sandbox,formica-meta-sandbox").split(",").map((n) => n.trim()).filter((n) => n !== "");
    const directory = new PostgresSessionDirectory(respondPool, schema);
    try {
      const report = await respond(sessionId, {
        sessions: directory,
        grants: new PostgresGrantStore(respondPool, schema),
        audit: new PostgresAuditLog(respondPool, schema),
        ...(temporal === undefined ? {} : { abort: (id: string, role: Role, why: string) => temporal.ops(role).stop(id, why).then(() => undefined) }),
        ...(env("FORMICA_RESPOND_SANDBOXES") === "false"
          ? {}
          : {
              deleteSandbox: async (id: string) => {
                const deleted: string[] = [];
                for (const namespace of namespaces) {
                  const api = kubeObjects(namespace);
                  if ((await api.get(CLAIM_GROUP, "sandboxclaims", claimName(id))) === undefined) continue;
                  await api.delete(CLAIM_GROUP, "sandboxclaims", claimName(id));
                  deleted.push(namespace);
                }
                return deleted;
              },
            }),
        ...(githubToken === undefined ? {} : { github: respondGitHub(env("FORMICA_GITHUB_URL") ?? "https://api.github.com", () => Promise.resolve(githubToken)) }),
        ...(flag(argv, "reason") === undefined ? {} : { reason: flag(argv, "reason")! }),
        log,
      });
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } finally {
      await temporal?.connection.close();
      await respondPool.end();
    }
    return;
  }
  if (argv[0] === "audit-verify") {
    // 監査の記録の鎖を初めから確かめる。最後の hash を外に写しておけば、鎖ごと作り直されたことにも気づける。
    const databaseUrl = process.env.DATABASE_URL ?? (process.env.DATABASE_URL_FILE === undefined ? undefined : readFileSync(process.env.DATABASE_URL_FILE, "utf8").trim());
    if (databaseUrl === undefined) throw new Error("audit-verify needs DATABASE_URL or DATABASE_URL_FILE");
    const verifyPool = createPool({ connectionString: verifiedDatabaseUrl(databaseUrl), max: 2 });
    try {
      const result = await new PostgresAuditLog(verifyPool, process.env.FORMICA_SCHEMA ?? "formica").verify();
      process.stdout.write(`${JSON.stringify(result)}\n`);
      if (!result.ok) process.exitCode = 1;
    } finally {
      await verifyPool.end();
    }
    return;
  }
  const config = parseProcessConfig(argv, process.env);
  const secrets = new FileSecretSource(config.secretsDir);
  const objects = store(config.objects);
  const fixed = store(config.fixed);
  const pool = createPool({ connectionString: config.databaseUrl, max: 20 });
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stop.abort());

  if (config.command === "dispatch") {
    // Aurora の mailbox と眠りの期限を、役割ごとの namespace の session の workflow への知らせに変える。常に一つ以上動かし、役割の
    // Pod が 0 のときも知らせを Temporal に積む。KEDA はその滞留で役割の Pod を起こす。
    const temporal = config.temporal;
    if (temporal === undefined) throw new Error("dispatch needs FORMICA_TEMPORAL_ADDRESS");
    const roles = (process.env.FORMICA_DISPATCH_ROLES ?? "").split(",").map((r) => r.trim()).filter((r) => r !== "");
    const layer = await fixedLayer(fixed, TOOL_CATALOG);
    await runDispatcher({ pool, schema: config.schema, roles, scaling: () => {
      // KEDA の desired_replicas が見る TPM は、評価に分けた分を引いた本番の分。評価の呼び出しは本番の記録に残らないので、
      // 引いておかないと、本番と評価を合わせて固定層の上限を越える数の Pod を増やす。
      const scaling = layer.rules().scaling;
      return scaling === undefined ? {} : { ...scaling, models: modelLimitsFor(scaling, "production") };
    }, repos: () => layer.rules().allowlist.repos, address: temporal.address, ...(temporal.namespacePrefix === undefined ? {} : { namespacePrefix: temporal.namespacePrefix }), ...(temporal.tokenFile === undefined ? {} : { tokenFile: temporal.tokenFile }), signal: stop.signal, log });
    await pool.end();
    return;
  }
  if (config.command === "connector") {
    // connector は取り込みだけをする。Slack は Socket Mode で、Outlook は delta query で formica から外へつなぐ。
    const target = await bus(config);
    if (target === undefined) throw new Error("the connector needs FORMICA_BUS");
    const self = JSON.parse(readFileSync(process.env.FORMICA_CONNECTOR_RULES_FILE ?? "/etc/formica/connector.json", "utf8")) as { selfSlack: string[]; dropTypes: string[] };
    const connector = new Connector({ bus: target, objects, rules: self });
    const server = await startWebhookServer({ connector, secrets }, { port: config.port, host: config.bindHost });
    if (config.slackUrl !== undefined) {
      const slack = new SlackClient({ baseUrl: config.slackUrl, token: () => secrets.get("slack-bot-token") });
      // Slack が落ちていても connector は起き、ほかの送信元を取り込み続ける。Slack にはつながるまでつなぎ直す。
      new SlackSocketMode(slack, () => secrets.get("slack-app-token"), { onError: (error) => log("slack socket failed", { error: String(error) }) }).begin((event, raw) =>
        connector.ingest(event, slackBody(raw)).then(() => undefined),
      );
    }
    const alarms = process.env.FORMICA_ALARM_QUEUE_URL;
    if (alarms !== undefined && alarms !== "") {
      // CloudWatch の alarm は本物を使う。既定のバスから届いた状態変化を、形をそろえて formica のバスに入れる。
      const poller = new AlarmQueuePoller({ source: new SqsAlarmSource({ sqs: new SQSClient({}), queueUrl: alarms }), connector });
      void (async () => {
        while (!stop.signal.aborted) await poller.poll().catch((error: unknown) => log("alarm poll failed", { error: String(error) }));
      })();
    }
    if (config.outlookUrl !== undefined) {
      const poller = new OutlookDeltaPoller({ baseUrl: config.outlookUrl, token: () => secrets.get("graph-token") });
      // 前の poll が終わってから次を始める。重ねると、同じ deltaLink の差分を二つの poll が取り込む。
      void (async () => {
        while (!stop.signal.aborted) {
          await poller
            .poll(async (mail) => {
              for (const { event, body } of mail) await connector.ingest(event, body);
            })
            .catch((error: unknown) => log("outlook poll failed", { error: String(error) }));
          await new Promise((resolve) => setTimeout(resolve, 60_000));
        }
      })();
    }
    stop.signal.addEventListener("abort", () => server.close());
    return;
  }

  const agent = parseAgentConfig(readFileSync(process.env.FORMICA_AGENT_FILE ?? "/etc/formica/agent.json", "utf8"));
  // 入れられない extension を選んだ YAML では起動しない。黙って無視すると、選んだはずの道具の無い役割が動く。
  const unsupported = unsupportedExtensions(agent.role, agent.extensions, config.sandbox.kind !== "none");
  if (unsupported.length > 0) throw new Error(`the ${agent.role} role cannot take the extensions ${unsupported.join(", ")}`);
  // builder、judge、Meta のほかの役割は、Agent の YAML に sandbox を書いたときだけ operator が Kubernetes のトークンと sandbox の
  // 上限と猶予を付ける。FORMICA_SANDBOX だけを渡されても、claim を作れずに毎回落ちる。
  if (config.sandbox.kind === "agent-sandbox" && agent.sandbox === undefined && !["builder", "judge", "meta"].includes(agent.role)) {
    throw new Error(`the ${agent.role} role is given FORMICA_SANDBOX but its Agent declares no sandbox; declare sandbox in the Agent`);
  }
  const dropped = droppedDeclarations(agent);
  if (dropped.length > 0) throw new Error(`the Agent declares ${dropped.join(" and ")}, which would be ignored`);
  const models = createModels();
  // モデルは Pod Identity の認証情報で Amazon Bedrock を呼ぶ。API キーは持たない。
  models.setProvider(amazonBedrockProvider());
  const roles: Role[] = [agent.role];
  // 固定層の denylist は、MCP のサーバーを起こす前と skill を読む前に確かめる。MCP の道具の一覧は信頼ポリシーを読むのに要るので、
  // 規則だけを先に一度読む。起動してから断ると、断ったサーバーの process がもう動いている。
  const startRules = parseFixedLayerRules(textOf(await fixed.get("rules.json")) ?? "");
  const sandboxImages = parseSandboxImages(process.env.FORMICA_SANDBOX_IMAGES);
  const refusals = denylistRefusals(startRules, agent, sandboxImages, [config.jobs?.image, config.jobs?.scorerImage]);
  if (refusals.length > 0) throw new Error(`the fixed layer's denylist refuses this Agent: ${refusals.join("; ")}`);
  const mcp =
    agent.mcp === undefined || agent.mcp.length === 0
      ? undefined
      : await createMcpExtension({
          servers: agent.mcp,
          // proxy には projected ServiceAccount token で名乗る。harness は upstream のトークンを持たない。
          connectHarness: (server) =>
            new StreamableHttpTransport({ url: server.url, fetch: proxyFetch(process.env.FORMICA_MCP_TOKEN_FILE ?? "/var/run/secrets/formica/mcp-token", (path) => readFileSync(path, "utf8")) }),
        });
  // MCP の道具も、一覧に足して Cedar の判定に載せる。
  const layer = await fixedLayer(fixed, [...TOOL_CATALOG, ...(mcp?.descriptors ?? [])]);

  if (config.command === "benchmark" || config.command === "replay" || config.command === "score") {
    // 評価の一回は、流す側の Job と採点する側の Job が同じ schema と同じ置き場を分け合う。どちらも --run で同じ id を受け取る。
    const id = flag(argv, "run");
    if (id === undefined || !/^[a-z0-9-]{1,40}$/.test(id)) throw new Error("--run must be a short lowercase id");
    const schema = `${config.schema}_eval_${id.replace(/-/g, "_")}`;
    // 採点する Job が後片付けする、流す側の sandbox の namespace。
    const runnerNamespace = process.env.FORMICA_SANDBOX_NAMESPACE;
    const runnerSandboxes = config.command === "score" && config.sandbox.kind === "agent-sandbox" && runnerNamespace !== undefined && runnerNamespace !== "" ? kubeObjects(runnerNamespace) : undefined;
    // 採点する側は、始めた側が写した configs.json のほかに何も無いことを確かめてから始める。評価の名前は置き場ができると見えるので、
    // ほかの評価で動く候補のコードが、この回の報告を先に仕込めるため。流す Job は schema ができるのを待ってから置き場に書くので、
    // schema を作る前に確かめれば、流す Job の書き込みと取り違えない。
    if (config.command === "score") {
      const planted = await plantedIn(new PrefixedObjectStore(objects, `evaluations/runs/${id}/`));
      if (planted.length > 0) throw new Error(`the evaluation ${id} already holds ${planted.slice(0, 5).join(", ")}; it may have been planted, so it is not scored`);
    }
    // 採点する側が、まだ無いことを確かめて schema を作る。先にあれば、評価される候補が中身を仕込んだかもしれないので止まる。
    // 流す側は、採点する側が作り終えるのを待ってから使う。
    {
      const client = await pool.connect();
      try {
        if (config.command === "score") {
          // 前の回が残した流す側と採点する側の sandbox を、この回を始める前に消す。評価は一つずつ流すので、どれも終わった回のもの。
          if (runnerSandboxes !== undefined) await releaseRunnerSandboxes(runnerSandboxes, log);
          const scorerNamespace = process.env.FORMICA_SCORER_SANDBOX_NAMESPACE;
          if (runnerSandboxes !== undefined && scorerNamespace !== undefined && scorerNamespace !== "") await releaseRunnerSandboxes(kubeObjects(scorerNamespace), log);
          try {
            await createSchemaExclusively(client, schema);
            // Meta の候補は、候補だけの利用者で、この schema の表にだけ触れる。
            // 流す Job は、今の版でも候補でも、judge と QA の記録を読めない利用者で、この schema の表にだけ触れる。
            await grantCandidate(client, schema);
          } catch (error) {
            // 作りかけの schema も、先に仕込まれていた schema も残さない。止める印と sandbox の後片付けは main の catch が受け持つ。
            await dropEvaluationSchema(client, schema).catch(() => undefined);
            throw error;
          }
        }
        else {
          await waitForSchema(client, schema);
          // 評価の schema は採点する Job が固定層の evaluator のイメージの migration で作る。流す harness のイメージの方が新しい
          // migration を持っていると、候補の利用者は表を作り替えられずに途中で落ちる。理由の分かる形で先に止める。
          await checkSchemaVersion(client, schema);
        }
      } finally {
        client.release();
      }
    }
    // 採点する側は、途中で失敗しても、作った schema と候補への許しを残さない。
    let scopedSandboxes: ScopedSandboxProvider | undefined;
    try {
      const run = new PrefixedObjectStore(objects, `evaluations/runs/${id}/`);
      // 採点する Job は、流す Job とは別の namespace から重い sandbox を取る。評価される候補のコードが judge の sandbox に触れないようにする。
      const scorerNamespace = process.env.FORMICA_SCORER_SANDBOX_NAMESPACE;
      const sandboxConfig =
        config.command === "score" && config.sandbox.kind === "agent-sandbox"
          ? (() => {
              if (scorerNamespace === undefined || scorerNamespace === "") throw new Error("the scorer needs FORMICA_SCORER_SANDBOX_NAMESPACE");
              return { ...config, sandbox: { ...config.sandbox, namespace: scorerNamespace } };
            })()
          : config;
      // 評価の一回の sandbox は、ほかの評価と分け合わず、終わったらすべて消す。
      scopedSandboxes = new ScopedSandboxProvider(await sandboxProvider(sandboxConfig), `${id}-${config.command}`);
      const common = { pool, schema, models, model: agent.model, rules: layer.rules, policy: layer.policy, fixed, sandboxes: scopedSandboxes, log };
      if (config.command === "score") {
        // 採点する側。固定層のイメージで、holdout を読める ServiceAccount で動く。流す側はここに書けない。
        if (config.holdout === undefined) throw new Error("the scorer needs FORMICA_HOLDOUT");
        const holdout = store(config.holdout);

        let finished: RunnerReport | undefined;
        const regression = flag(argv, "regression");
        // Meta の候補は、予算で止めるコードも自分のソースなので予算を無視できる。待つあいだも Bedrock の記録から使った分を
        // 数え、採用条件の Rego が拒む予算の 1.25 倍を越えたら、止める印を置いて採点をやめる。
        const candidateBudget = flag(argv, "adopt") === "meta" ? Number(flag(argv, "budget")) : Number.NaN;
        const usageBucket = process.env.FORMICA_USAGE_BUCKET;
        const usagePrefix = process.env.FORMICA_USAGE_PREFIX;
        const runnerRole = process.env.FORMICA_RUNNER_ROLE_NAME;
        const overspent =
          usageBucket === undefined || usagePrefix === undefined || runnerRole === undefined
            ? () => Promise.resolve(undefined)
            : spendWatch({
                budget: candidateBudget,
                markedAt: async () => {
                  const mark = JSON.parse(textOf(await objects.get(`evaluations/locks/candidate/${id}.json`)) ?? "{}") as { at?: number };
                  return typeof mark.at === "number" ? mark.at : undefined;
                },
                spent: async (from, to) =>
                  meteredCost({ logs: store({ kind: "s3", bucket: usageBucket, prefix: "" }), prefix: usagePrefix, roleName: runnerRole, prices: parsePrices(textOf(await fixed.get("prices.json"))), from, to }),
              });
        const score = await runScorer({
          ...common,
          sandboxAudit: auditToStdout,
          // Job は四時間で殺される。そのあとの Bedrock の記録の待ちと合わせて間に合うよう、二時間半で待つのをやめ、finally で schema と sandbox を片付ける。
          deadline: Date.now() + Number(process.env.FORMICA_SCORE_WAIT_MS ?? 150 * 60_000),
          signal: stop.signal,
          objects: run,
          holdout: new PrefixedObjectStore(holdout, `evaluations/${id}/`),
          verdicts: new PrefixedObjectStore(objects, `evaluations/scores/${id}/verdicts/`),
          kind: flag(argv, "kind") === "replay" ? "replay" : "benchmark",
          ...(flag(argv, "kind") === "replay" ? { replayConditions: { budget: Number(flag(argv, "budget")), from: flag(argv, "from") ?? "", to: flag(argv, "to") ?? "" } } : {}),
          eventBodies: objects,
          // Outer の候補は、比べる今の版が流した回帰 scenario の組だけを流す。
          ...(regression === undefined
            ? {}
            : {
                regression: {
                  holdout,
                  prefix: regression,
                  ...(flag(argv, "adopt") === "outer" && flag(argv, "against") !== undefined
                    ? { only: () => regressionsRunBy(objects, flag(argv, "against")!) }
                    : {}),
                },
              }),
          // Meta の候補は、比べる今の版の採点する Job が書いた採点用の scenario で測る。
          ...(flag(argv, "adopt") === "meta" && flag(argv, "against") !== undefined ? { scenariosFrom: new PrefixedObjectStore(holdout, `evaluations/${flag(argv, "against")!}/`) } : {}),
          // 再生では、採点する側も同じ範囲を自分で archive から読み、そこから仕事の数を決める。
          replayed: async () => {
            const rule = process.env.FORMICA_SCORER_REPLAY_RULE_ARN;
            const queue = process.env.FORMICA_SCORER_REPLAY_QUEUE_URL;
            // EventBridge では採点する側が自分の rule と queue で読む。NATS では読み手ごとに consumer を作るので、同じ bus のままでよい。
            const own =
              config.bus.kind === "nats"
                ? config
                : config.bus.kind === "eventbridge" && config.bus.replay !== undefined && rule !== undefined && queue !== undefined
                  ? { ...config, bus: { ...config.bus, replay: { ...config.bus.replay, ruleArn: rule, queueUrl: queue } } }
                  : undefined;
            if (own === undefined) throw new Error("the scorer needs its own replay rule and queue");
            const target = await bus(own);
            if (target === undefined) throw new Error("the scorer needs FORMICA_BUS with an archive to count the replayed work");
            // 再生を始めるのは採点する側だけ。同じ一つの再生を流す側の rule にも当て、その名前を流す側に知らせる。流す側は再生を
            // 始められないので、採点する側の queue に別の再生を流し込んで、数える仕事を減らすことはできない。
            const events: FormicaEvent[] = [];
            const runnerRule = config.bus.kind === "eventbridge" ? config.bus.replay?.ruleArn : undefined;
            for await (const event of target.replay(
              { from: flag(argv, "from") ?? "", to: flag(argv, "to") ?? "" },
              {
                ...(runnerRule === undefined ? {} : { alsoTo: [runnerRule] }),
                onStart: async (name) => {
                  if (!(await run.putIfAbsent("replay.json", JSON.stringify({ name })))) throw new Error("replay.json existed before the scorer started the replay");
                },
              },
            ))
              events.push(event);
            return events;
          },
          report: async () => {
            // 流す Job が報告を書けずに終わったなら、待たずに投げて片付けに入る。
            finished = await readRunReport(run, overspent);
            return finished;
          },
          pollMs: 2_000,
        });
        // 流す Job の報告は、流す Job の役割が書ける置き場にあり、あとで流れる候補が書き換えられる。終わった時点の報告を、
        // 採点する Job だけが書ける置き場に写し、採否はそこから読む。
        // 報告が来たら、まず流す側を止めさせる。候補は報告を書いたあとも Bedrock を呼び続けられ、このあとの記録の待ちのあいだは
        // 使いすぎの見張りが止まるので、ここで止めないと上限の無いまま使い続けられる。
        await run.put("stop.json", JSON.stringify({ at: Date.now(), reason: REPORTED }));
        // 流す Job が使ったお金は、流す Job が書ける報告ではなく、Bedrock が AWS の側で書いた呼び出しの記録から数える。記録が
        // 置き場に届くまで待ってから読む。数える区間は、始めた側が流す Job を作る前に置いた評価の印の時刻から、記録が届き終える
        // まで。印は Outer と Meta のほかは書けず、評価は一つずつ流れるので、この区間に流す Job の役割が呼んだものはすべてこの回の
        // もの。流す Job には Meta が自動で merge できる builder のコードが入るので、Outer の今の版と候補の費用も同じく数える。
        const meterRun = async (): Promise<number> => {
          const usageBucket = process.env.FORMICA_USAGE_BUCKET;
          const usagePrefix = process.env.FORMICA_USAGE_PREFIX;
          const runnerRole = process.env.FORMICA_RUNNER_ROLE_NAME;
          if (usageBucket === undefined || usagePrefix === undefined || runnerRole === undefined) throw new Error("the scorer needs FORMICA_USAGE_BUCKET, FORMICA_USAGE_PREFIX and FORMICA_RUNNER_ROLE_NAME");
          // 印の置き場は、始めた側が流す Job の形で決まる。今の版の再生も、base の commit のソースで流すときは候補の置き場になる。
          // --adopt から推し量ると食い違うので、両方の置き場を読む。印は Outer と Meta のほかは書けず、一つの回には一つしか置かない。
          // 両方にあれば、早い方の時刻から数え、費用を数え落とさない。採点する Job の引数は admission policy が形を固めているので、
          // 置き場を引数では渡さない。
          const marks = await Promise.all(["candidate", "trusted"].map(async (place) => JSON.parse(textOf(await objects.get(`evaluations/locks/${place}/${id}.json`)) ?? "{}") as { at?: number }));
          const times = marks.map((m) => m.at).filter((at): at is number => typeof at === "number");
          const mark = { at: times.length === 0 ? undefined : Math.min(...times) };
          if (typeof mark.at !== "number") throw new Error("the evaluation mark is missing; its spending cannot be counted");
          const settleMs = Number(process.env.FORMICA_USAGE_SETTLE_MS ?? 15 * 60_000);
          const meter = new BedrockInvocationLogMeter({
            logs: store({ kind: "s3", bucket: usageBucket, prefix: "" }),
            prefix: usagePrefix,
            roleName: runnerRole,
            prices: parsePrices(textOf(await fixed.get("prices.json"))),
            settleMs,
            pollMs: 5 * 60_000,
            maxWaitMs: 60 * 60_000,
          });
          const metered = await meter.cost({ from: mark.at, to: Date.now() + settleMs });
          // 数えられなければ採らない。報告より少なく数えたときは報告の方を使う。報告は流す側が書けるが、大きい方を取る限り、
          // 流す側は自分の費用を下げられない。
          return metered === undefined ? Number.POSITIVE_INFINITY : Math.max(metered, Number(finished?.cost ?? 0));
        };
        const meteredCostOfRun = await meterRun();
        if (finished !== undefined) finished = { ...finished, cost: meteredCostOfRun };
        await objects.put(`evaluations/scores/${id}/report.json`, JSON.stringify(finished));
        // 流す Job の置き場は、評価される側が読み書きできる。採点が済んだら作業ツリーの bundle ごと消し、あとで流れる Meta の
        // 候補が今の版の成果を自分の置き場に写して、自分の点として採点させられないようにする。
        await clearRun(run);
        await objects.put(`evaluations/scores/${id}/score.json`, JSON.stringify(score));
        if (flag(argv, "adopt") === "outer") {
          // Outer の候補の版の採否も、この固定層のイメージの Job が決める。
          const against = flag(argv, "against");
          const role = flag(argv, "role");
          const version = Number(flag(argv, "version"));
          if (against === undefined || role === undefined || !Number.isInteger(version)) throw new Error("--adopt outer needs --against, --role and --version");
          await decideOuter({
            objects,
            adoption: new OpaAdoption({ policies: async () => ({ "outer.rego": textOf(await fixed.get("adoption/outer.rego")) ?? "" }), log: new PrefixedObjectStore(objects, `evaluations/scores/${id}/`) }),
            run: id,
            change: { against, role, version },
          });
        }
        if (flag(argv, "adopt") === "meta") {
          // Meta の候補の採否は、この固定層のイメージの Job が決める。比べる相手と候補の commit は引数で受け取る。
          const against = flag(argv, "against");
          const bundleKey = flag(argv, "bundle");
          const sha = flag(argv, "sha");
          const base = flag(argv, "base");
          if (against === undefined || bundleKey === undefined || sha === undefined || base === undefined) throw new Error("--adopt meta needs --against, --bundle, --sha and --base");
          const candidateCost = meteredCostOfRun;
          const decision = await decideMeta({
            candidateCost,
            objects,
            adoption: new OpaAdoption({ policies: async () => ({ "meta.rego": textOf(await fixed.get("adoption/meta.rego")) ?? "" }), log: new PrefixedObjectStore(objects, `evaluations/scores/${id}/`) }),
            run: id,
            change: { against, bundleKey, sha, base },
            workDir: process.env.TMPDIR ?? "/tmp",
          });
          // 決定を、formica のリポジトリの ruleset が merge の条件にする commit status として残す。書けるのは採点する Job の App
          // だけで、Meta も評価される候補も、この status を付けられない。
          if (config.github !== undefined && config.formicaRepo !== undefined) {
            await reportScorerStatus(new GitHubClient({ baseUrl: config.github.apiUrl, token: () => secrets.get("github-token") }), config.formicaRepo, sha, decision);
          }
        }
      } else if (config.command === "benchmark") {
        // 流す側。judge と QA を持たず、holdout を読めない ServiceAccount で動く。
        // 流す側は本番の schema を読まない。始めた側が写した planner と builder の設定だけを使う。
        const report = await runBenchmark({ ...common, objects: run, configs: await runConfigs(run) });
        await run.put("report.json", JSON.stringify(report));
      } else {
        const target = await bus(config);
        if (target === undefined) throw new Error("replays need FORMICA_BUS with an archive");
        const report = await runReplay({
          ...common,
          objects: run,
          // 流す側は再生を始めず、採点する側が始めた再生の名前を待って、それを受け取る。
          events: target.replay({ from: flag(argv, "from") ?? "", to: flag(argv, "to") ?? "" }, { join: await replayName(run) }),
          budget: Number(flag(argv, "budget") ?? "0"),
          eventBodies: objects,
          configs: await runConfigs(run),
        });
        await run.put("report.json", JSON.stringify(report));
      }
    } finally {
      // この一回で取った sandbox は、成功しても失敗しても残さない。
      await scopedSandboxes?.releaseAll().catch((error: unknown) => log("could not release the evaluation sandboxes", { error: String(error) }));
      if (config.command === "score") {
        // 流す Job が SIGKILL や期限で finally を通らずに終わると、取った sandbox は Retain のまま動き続ける。採点する Job が終わる
        // ときは、理由によらず止める印を置いて候補を止めさせ、流す側の sandbox を消す。
        await new PrefixedObjectStore(objects, `evaluations/runs/${id}/`).put("stop.json", JSON.stringify({ at: Date.now(), reason: "the scorer finished" })).catch(() => undefined);
        // 採点が終われば、この一回の schema は要らない。消せば候補の利用者への許しも消え、表も Aurora に残らない。Job を消されて
        // 猶予のうちに終えなければならないときにも残さないよう、待つ前に消す。
        const client = await pool.connect();
        try {
          await dropEvaluationSchema(client, schema);
        } finally {
          client.release();
        }
        if (runnerSandboxes !== undefined) {
          // 候補を止める見張りは印を三十秒おきに見る。その前に消すと、候補が sandbox を取り直して残すので、見張りが止め終える
          // まで待ってから消す。Job の Pod の終わりの猶予は、この待ちと後片付けより長くしてある。
          await new Promise((resolve) => setTimeout(resolve, STOP_SETTLE_MS));
          await releaseRunnerSandboxes(runnerSandboxes, log);
        }
      }
    }
    await pool.end();
    return;
  }

  if (config.command === "watch") {
    // 同じ会話を何人もが見られるよう、lease を取らずに読み取り専用で開いて表示する。書き込みはしない。
    const sessionId = argv[1] ?? "pm";
    await readSession(pool, config.schema, sessionId, async (harness) => {
      const root = await harness.root(BACKGROUND_CONTEXT);
      // 長く続く会話で見たいのは今の様子なので、新しいほうから二百件を取り、古い順に並べて出す。
      const { items } = await root.entries({ order: "descending" }, 200, undefined, BACKGROUND_CONTEXT);
      for (const entry of [...items].reverse()) process.stdout.write(`${entry.kind}\t${JSON.stringify(entry.model ?? entry.data ?? null).slice(0, 400)}\n`);
    });
    await pool.end();
    return;
  }

  const sandboxes = await sandboxProvider(config);
  const holdout = config.holdout === undefined ? undefined : store(config.holdout);
  const github = config.github;
  const temporal = config.temporal;
  // 認証の proxy を通すときは、要求ごとにどの session のものかを proxy に伝える。proxy はそれを監査の記録に残し、取り消された
  // session を断る。git は頭を足せないので、接続の道に session を入れる。
  const viaProxy = process.env.FORMICA_CREDENTIAL_TOKEN_FILE !== undefined && process.env.FORMICA_CREDENTIAL_TOKEN_FILE !== "";
  const proxyHeaders = viaProxy ? { headers: sessionHeaders } : {};
  // 依る proxy がどれも答えるまで session を開かない。答えないまま開くと、書けないまま仕事を始めて途中で落ち、試し直しを繰り返す。
  const dependencies: Dependency[] = [
    ...(viaProxy && github !== undefined ? [{ name: "the credential proxy", url: healthzOf(github.apiUrl) }] : []),
    ...(viaProxy && config.slackUrl !== undefined && (github === undefined || new URL(config.slackUrl).origin !== new URL(github.apiUrl).origin) ? [{ name: "the credential proxy for Slack", url: healthzOf(config.slackUrl) }] : []),
    ...(process.env.FORMICA_WEB_URL === undefined || process.env.FORMICA_WEB_URL === "" ? [] : [{ name: "the web proxy", url: healthzOf(process.env.FORMICA_WEB_URL) }]),
    ...(agent.mcp ?? []).flatMap((server) => ("url" in server ? [{ name: `the MCP proxy for ${server.name}`, url: healthzOf(server.url), accept: (status: number) => status < 500 }] : [])),
  ];
  const readyFile = process.env.FORMICA_READY_FILE;
  if (readyFile !== undefined && readyFile !== "") markReady(readyFile, false);
  await waitForDependencies(dependencies, { signal: stop.signal, log });
  const unwatchReadiness = readyFile === undefined || readyFile === "" ? undefined : watchReadiness(readyFile, dependencies, { log });
  const formica = await startFormica({
    policyVersion: layer.version,
    ...(temporal === undefined
      ? {}
      : {
          orchestration: {
            address: temporal.address,
            ...(temporal.namespacePrefix === undefined ? {} : { namespacePrefix: temporal.namespacePrefix }),
            ...(temporal.tokenFile === undefined ? {} : { token: () => readFileSync(temporal.tokenFile!, "utf8").trim() }),
            ...(temporal.capacity === undefined ? {} : { capacity: temporal.capacity }),
            ...(temporal.shutdownGraceMs === undefined ? {} : { shutdownGraceMs: temporal.shutdownGraceMs }),
          },
        }),
    ...(config.formicaRepo === undefined ? {} : { formicaRepo: config.formicaRepo }),
    ...(config.capacity === undefined ? {} : { capacity: config.capacity }),
    pool,
    schema: config.schema,
    ...(process.env.FORMICA_CONFIGS_SCHEMA === undefined ? {} : { configsSchema: process.env.FORMICA_CONFIGS_SCHEMA }),
    ...(process.env.FORMICA_CONFIGS_READERS === undefined ? {} : { configsReaders: process.env.FORMICA_CONFIGS_READERS.split(",").filter(Boolean) }),
    ...(process.env.FORMICA_MIGRATE === "false" ? { migrate: false } : {}),
    // builder の process は、builder の session の行と、builder の作業の session と、その間の依頼と返事だけを書ける利用者でつなぐ。
    ...(process.env.FORMICA_CONFINE_BUILDER === undefined ? {} : { confine: [{ user: process.env.FORMICA_CONFINE_BUILDER, role: "builder", sessionPrefix: "builder-" }] }),
    ...(process.env.FORMICA_SHARE_SCHEMA_WITH === undefined ? {} : { shareWith: process.env.FORMICA_SHARE_SCHEMA_WITH.split(",").filter(Boolean) }),
    holder: config.holder,
    roles,
    models,
    model: agent.model,
    ...(agent.smallModel === undefined ? {} : { smallModel: agent.smallModel }),
    rules: layer.rules,
    policy: layer.policy,
    objects,
    ...(holdout === undefined ? {} : { holdout }),
    fixed,
    sandboxes,
    // 雛形を書かなければ、formica の node の雛形を使う。sandbox の admission が許す名前で、rig の無い仕事もこれで動く。
    sandboxPool: agent.sandbox?.pool ?? "node",
    // 重い sandbox で流したすべての command を、モデルの選ぶツールが止められない harness の側で Pod の log に残す。
    sandboxAudit: auditToStdout,
    ...(agent.sandbox?.idleSeconds === undefined ? {} : { sandboxIdleMs: agent.sandbox.idleSeconds * 1000 }),
    // 役割は自分の GitHub App の名で読み書きする。トークンはこの役割の Pod にだけつながる Secret にある。
    ...(github === undefined || config.githubLogin === undefined
      ? {}
      : {
          identities: {
            [agent.role]: {
              login: config.githubLogin,
              github: new GitHubClient({ baseUrl: github.apiUrl, token: roleCredential(secrets, "github-token"), ...proxyHeaders }),
              git: viaProxy ? sessionGitRemote({ baseUrl: github.gitUrl, token: roleCredential(secrets, "github-token") }) : { baseUrl: github.gitUrl, token: roleCredential(secrets, "github-token") },
            },
          },
        }),
    logins: config.githubLogins,
    ...(config.slackUrl === undefined ? {} : { slack: new SlackClient({ baseUrl: config.slackUrl, token: roleCredential(secrets, "slack-bot-token"), ...proxyHeaders }) }),
    ...(agent.role === "triage" ? { bus: (await bus(config))! } : {}),
    // triage は本番の alarm、固定層が許した log group、AWS のセキュリティの finding を読むだけの道具で調べる。IAM の role も読むだけ。
    ...(agent.role === "triage" && (process.env.AWS_REGION ?? "") !== "" ? { observe: awsObserve(process.env.AWS_REGION!) } : {}),
    ...(agent.lsp === undefined ? {} : { lsp: agent.lsp }),
    ...(agent.extensions === undefined ? {} : { selectedExtensions: agent.extensions }),
    // skill は起動するときに読み、読めなければ起動しない。宣言が無ければ役割の既定の skill を読む。
    skills: loadSkills(agent.role, agent.skills, undefined, startRules),
    sandboxImages,
    ...(agent.maxTurns === undefined ? {} : { maxTurns: agent.maxTurns }),
    ...(agent.harness === undefined ? {} : { harness: agent.harness }),
    ...(mcp === undefined ? {} : { extraExtensions: [mcp.extension] }),
    ...(agent.contextWindow === undefined ? {} : { contextWindow: agent.contextWindow }),
    ...(agent.extensionSettings === undefined ? {} : { extensionSettings: agent.extensionSettings }),
    ...(agent.thinkingLevel === undefined ? {} : { thinkingLevel: agent.thinkingLevel }),
    // web の道具は web の proxy を通す。AgentCore を呼ぶ権限は proxy だけが持ち、読んでよいサイトも proxy が確かめる。
    // FORMICA_WEB_URL を渡さなければ web の道具は入らない。
    ...(process.env.FORMICA_WEB_URL === undefined || process.env.FORMICA_WEB_URL === ""
      ? {}
      : (() => {
          const client = new WebProxyClient({ url: process.env.FORMICA_WEB_URL, token: () => readFileSync(process.env.FORMICA_WEB_TOKEN_FILE ?? "/var/run/secrets/formica-web/web-token", "utf8") });
          return { web: { search: client, fetch: client } };
        })()),
    ...(config.jobs === undefined || config.formicaRepo === undefined
      ? {}
      : {
          loops: {
            evaluations: new JobEvaluations({
              jobs: new KubeJobRunner(config.jobs.namespace),
              objects,
              configs: new PostgresConfigRegistry(pool, process.env.FORMICA_CONFIGS_SCHEMA ?? config.schema),
              runnerImage: config.jobs.image,
              scorerImage: config.jobs.scorerImage,
              runnerServiceAccount: config.jobs.serviceAccount,
              scorerServiceAccount: config.jobs.scorerServiceAccount,
            }),
            formicaRepo: config.formicaRepo,
          },
        }),
    log,
  });
  log("formica started", { role: agent.role, holder: config.holder, policyVersion: layer.version() });
  // secretary の process は、話す場所の入口を Pod の loopback に開く。CLI は kubectl port-forward で届く。
  const gateway =
    agent.role === "secretary"
      ? await (async () => {
          const { startSecretaryGateway, SECRETARY_AUDIENCE } = await import("./secretary-gateway.ts");
          const { PostgresEventStore, PostgresSessionDirectory } = await import("@formica/storage-postgres");
          const namespace = process.env.FORMICA_NAMESPACE ?? readFileSync("/var/run/secrets/kubernetes.io/serviceaccount/namespace", "utf8").trim();
          return startSecretaryGateway({
            pool,
            schema: config.schema,
            directory: new PostgresSessionDirectory(pool, config.schema),
            rules: layer.rules,
            // 話す人が yes と打った頼みは、入口が triage に送る。
            objects,
            events: new PostgresEventStore(pool, config.schema),
            policy: layer.policy,
            verifier: new TokenReviewVerifier(undefined, SECRETARY_AUDIENCE),
            namespace,
            port: Number(process.env.FORMICA_SECRETARY_PORT ?? "8790"),
            log,
          });
        })()
      : undefined;
  await formica.run(stop.signal);
  gateway?.close();
  unwatchReadiness?.();
  await mcp?.close();
  await pool.end();
}

/**
 * dispatcher の巡回。NOTIFY で起こされるか一秒ごとに、仕事のある session を workflow に知らせる。Temporal の接続は token を
 * 読み直してつなぎ直す。
 */
async function runDispatcher(options: { pool: ReturnType<typeof createPool>; schema: string; roles: readonly string[]; scaling: () => unknown; repos: () => readonly string[]; address: string; namespacePrefix?: string; tokenFile?: string; signal: AbortSignal; log: typeof log }): Promise<void> {
  const { Client, Connection } = await import("@temporalio/client");
  const { Dispatcher, keepRunning, namespaceOf, runRoleWorker } = await import("@formica/orchestration");
  const { controlActivities, controlWriter } = await import("./orchestrated.ts");
  const { PostgresSessionDirectory, MAILBOX_CHANNEL } = await import("@formica/storage-postgres");
  const token = () => (options.tokenFile === undefined ? undefined : readFileSync(options.tokenFile, "utf8").trim());
  const first = token();
  // token を渡すと SDK は TLS を既定で使う。cluster の中の frontend は TLS を使わず、NetworkPolicy で formica の Pod からだけ届く。
  const connection = await Connection.connect({ address: options.address, ...(first === undefined ? {} : { apiKey: first, tls: false }) });
  const clients = new Map<string, InstanceType<typeof Client>>();
  const directory = new PostgresSessionDirectory(options.pool, options.schema);
  const dispatcherClient = (role: string) => {
    let c = clients.get(role);
    if (c === undefined) {
      c = new Client({ connection, namespace: namespaceOf(role, options.namespacePrefix) });
      clients.set(role, c);
    }
    return c;
  };
  const dispatcher = new Dispatcher({
    client: dispatcherClient,
    roles: options.roles,
    claimable: (role, exclude) => directory.claimable(role as Role, 500, exclude, "all"),
    park: (_role, sessionId) => directory.park(sessionId, true),
    repos: options.repos,
    log: options.log,
  });
  const revive = () =>
    dispatcher
      .revive((role, after, limit) => directory.parked(role as Role, limit, after), (sessionId) => directory.park(sessionId, false))
      .then((revived) => (revived.length > 0 ? options.log("sessions running again", { sessions: revived }) : undefined))
      .catch((error: unknown) => options.log("could not revive the parked sessions", { error: String(error) }));
  let wake: (() => void) | undefined;
  const listener = await options.pool.connect();
  listener.on("notification", () => wake?.());
  await listener.query(`LISTEN ${MAILBOX_CHANNEL}`);
  // token は kubelet が入れ替えるので、一定の間隔で読み直して接続に渡す。
  const refresh = setInterval(() => {
    const next = token();
    if (next !== undefined) connection.setApiKey(next);
  }, 5 * 60_000);
  // session の workflow は dispatcher の Pod が進める。役割の Pod が 0 でも workflow は進み、activity を役割の task queue に積む。
  // 一つの役割の worker が落ちても、ほかの役割の workflow を止めないよう、役割ごとに動かし直す。
  const workflowWorkers = options.roles.map((role) =>
    keepRunning(
      role,
      () => runRoleWorker({ address: options.address, namespace: namespaceOf(role, options.namespacePrefix), role, control: controlActivities(directory, role, options.repos), signal: options.signal, ...(options.tokenFile === undefined ? {} : { token: () => token()! }) }),
      { signal: options.signal, log: options.log },
    ),
  );
  // 固定層の scaling の上限を Aurora に置く。KEDA が読む desired_replicas はこれで Pod の数を抑える。役割の利用者は書けない。
  const { ScalingStore } = await import("@formica/storage-postgres");
  const scaling = new ScalingStore(options.pool, options.schema);
  const publish = () => scaling.publish(options.scaling()).then(() => scaling.prune()).catch((error: unknown) => options.log("could not publish the scaling limits", { error: String(error) }));
  await publish();
  // Agent の schedules を、役割の namespace の Temporal の Schedule にそろえる。コントローラが集めた ConfigMap を一分ごとに読む。
  const { reconcileSchedules } = await import("@formica/orchestration");
  const schedulesFile = process.env.FORMICA_SCHEDULES_FILE ?? "/etc/formica-schedules/schedules.json";
  const syncSchedules = async () => {
    let desired: { role: string; name: string; cron: string; task: string }[];
    try {
      desired = JSON.parse(readFileSync(schedulesFile, "utf8")) as typeof desired;
    } catch {
      return;
    }
    for (const role of options.roles) {
      const changed = await reconcileSchedules(dispatcherClient(role), role, desired).catch((error: unknown) => {
        options.log("could not reconcile the schedules", { role, error: String(error) });
        return undefined;
      });
      if (changed !== undefined && changed.created.length + changed.updated.length + changed.deleted.length > 0) options.log("schedules reconciled", { role, ...changed });
      if (changed?.failed !== undefined) options.log("some schedules could not be made", { role, failed: changed.failed });
    }
  };
  await syncSchedules();
  // 多数の session を見張り、滞留と落ちを triage に障害として知らせる。同じ知らせは mailbox の ID で一度だけ届く。
  const { patrol, SessionOps } = await import("@formica/orchestration");
  // stuck と失敗の知らせは triage の session にだけ書く。
  const control = controlWriter(directory, "triage");
  // 見張りは一回に読む数を絞るので、役割ごとにどこまで読んだかを回をまたいで覚える。
  const cursor = new Map<string, number>();
  // 届けた知らせと、役割ごとに新しく知らせた時刻。一つの役割が triage を知らせで埋めないよう、一時間の数を数える。
  const memory = { told: new Set<string>(), sent: new Map<string, number[]>() };
  const watch = () =>
    patrol((role) => new SessionOps(dispatcherClient(role)), options.roles, (input) => control.write({ sessionId: "triage", ...input }), {
      thresholdMs: Number(process.env.FORMICA_STUCK_SECONDS ?? "900") * 1000,
      sessions: (role) => directory.openSessions(role as Role),
      repos: options.repos,
      cursor,
      memory,
      log: options.log,
    }).catch((error: unknown) =>
      options.log("patrol failed", { error: String(error) }),
    );
  const published = setInterval(() => void publish().then(syncSchedules).then(watch).then(revive), 60_000);
  options.log("dispatcher started", { roles: options.roles });
  try {
    while (!options.signal.aborted) {
      await dispatcher.tick().catch((error: unknown) => options.log("dispatch round failed", { error: String(error) }));
      // 待ち終えたら abort の聞き手を外す。外さないと、毎秒と知らせのたびに一つずつ増え、dispatcher の Pod の中にたまり続ける。
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          options.signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, 1_000);
        wake = done;
        options.signal.addEventListener("abort", done, { once: true });
      });
    }
  } finally {
    clearInterval(refresh);
    clearInterval(published);
    listener.release();
    await Promise.all(workflowWorkers);
    await connection.close();
  }
}

/** 止める印を置いてから、候補を止める見張りが印に気づいて止め終えるまでの時間。見張りの間隔より長くする。 */
const STOP_SETTLE_MS = Number(process.env.FORMICA_STOP_SETTLE_MS ?? 45_000);

/**
 * 評価の Job が途中で落ちたときの後始末。流す Job は失敗の印を置き、採点する Job を待たせない。採点する Job は、どの段で落ちても
 * 止める印を置いて候補を止めさせ、流す側の sandbox を消す。始めの段で落ちると、評価の一回の finally には届かないので、ここで行う。
 */
async function failRun(error: unknown): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0] === "candidate" ? argv[argv.indexOf("--") + 1] : argv[0];
  const id = flag(argv, "run");
  if ((command !== "benchmark" && command !== "replay" && command !== "score") || id === undefined || !/^[a-z0-9-]{1,40}$/.test(id)) return;
  const location = process.env.FORMICA_OBJECTS;
  if (location === undefined || location === "") return;
  const run = new PrefixedObjectStore(store(parseStoreLocation(location)), `evaluations/runs/${id}/`);
  if (command !== "score") return void (await markRunFailed(run, error));
  await run.put("stop.json", JSON.stringify({ at: Date.now(), reason: `the scorer failed: ${String(error).slice(0, 300)}` })).catch(() => undefined);
  const runnerNamespace = process.env.FORMICA_SANDBOX_NAMESPACE;
  if (process.env.FORMICA_SANDBOX === "agent-sandbox" && runnerNamespace !== undefined && runnerNamespace !== "") {
    await new Promise((resolve) => setTimeout(resolve, STOP_SETTLE_MS));
    await releaseRunnerSandboxes(kubeObjects(runnerNamespace), log);
    // 採点する側の judge と QA の sandbox も、この process の後片付けに届かなかったので消す。
    const scorerNamespace = process.env.FORMICA_SCORER_SANDBOX_NAMESPACE;
    if (scorerNamespace !== undefined && scorerNamespace !== "") await releaseRunnerSandboxes(kubeObjects(scorerNamespace), log);
  }
}

main().catch(async (error: unknown) => {
  log("formica stopped with an error", { error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
  await failRun(error);
  process.exit(1);
});
