import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import { describe, expect, it } from "vitest";

type Doc = { kind?: string; metadata?: { name?: string; namespace?: string }; spec?: Record<string, unknown> } & Record<string, unknown>;

const deploy = fileURLToPath(new URL("../../deploy/", import.meta.url));

function documents(dir = deploy): Doc[] {
  const out: Doc[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...documents(path));
    else if (entry.name.endsWith(".yaml")) for (const d of parseAllDocuments(readFileSync(path, "utf8"))) out.push(d.toJS() as Doc);
  }
  return out.filter((d) => d !== null && typeof d === "object");
}

const all = documents();
const find = (kind: string, name: string, namespace?: string) =>
  all.find((d) => d.kind === kind && d.metadata?.name === name && (namespace === undefined || d.metadata?.namespace === namespace));

/** 役割の Pod が読む環境変数。役割の既定の ConfigMap に Agent の env を重ねる。operator は ConfigMap を envFrom でつなぎ、Agent の env を後ろに並べる。 */
const roleEnv = (role: string): Record<string, string> => {
  const agent = all.find((d) => d.kind === "Agent" && (d.spec as { role: string }).role === role)!.spec as { env?: { name: string; value: string }[] };
  const defaults = ((find("ConfigMap", `formica-role-${role}`, "formica") as { data?: Record<string, string> } | undefined)?.data ?? {});
  return { ...defaults, ...Object.fromEntries((agent.env ?? []).map((e) => [e.name, e.value])) };
};

describe("the deploy manifests", () => {
  it("open no door to the outside of the cluster", () => {
    for (const doc of all.filter((d) => d.kind === "Service")) {
      expect([undefined, "ClusterIP"], doc.metadata?.name).toContain(doc.spec?.type);
    }
    expect(all.filter((d) => d.kind === "Ingress" || d.kind === "Gateway" || d.kind === "HTTPRoute")).toEqual([]);
    // CRD は Pod の schema を丸ごと持つので hostPort の欄の定義を含む。見るのは formica が置く workload だけ。
    for (const doc of all.filter((d) => d.kind !== "CustomResourceDefinition")) {
      expect(JSON.stringify(doc), doc.metadata?.name).not.toMatch(/"hostNetwork":true|"hostPort"/);
    }
  });

  it("use only the third-party kinds whose controllers have a pinned version and a vendored CRD", () => {
    const versions = readFileSync(join(deploy, "crds/third-party/VERSIONS"), "utf8");
    const owner: Record<string, string> = { "external-secrets.io": "external-secrets", "keda.sh": "keda", "agents.x-k8s.io": "agent-sandbox", "extensions.agents.x-k8s.io": "agent-sandbox" };
    const crds = new Set(all.filter((d) => d.kind === "CustomResourceDefinition").map((d) => d.metadata?.name));
    for (const doc of all) {
      const group = (typeof doc.apiVersion === "string" ? doc.apiVersion : "").split("/")[0] ?? "";
      if (!(group in owner)) continue;
      expect(versions, `${doc.kind} needs ${owner[group]}`).toMatch(new RegExp(`^${owner[group]} \\S+$`, "m"));
      const plural = `${String(doc.kind).toLowerCase()}${String(doc.kind).endsWith("s") ? "es" : "s"}.${group}`;
      expect(crds.has(plural), plural).toBe(true);
    }
  });

  // operator/internal/controller/agent_controller.go の secretNamesOf と同じ既定。operator の試験が同じ値を確かめる。
  // GitHub の App と Slack の bot の秘密は、役割の Pod にはつながず、認証の proxy だけが持つ。
  const defaultSecrets: Record<string, string[]> = {
    triage: ["formica-database"],
    pm: ["formica-database"],
    qa: ["formica-database"],
    planner: ["formica-database"],
    builder: ["formica-database-builder"],
    judge: ["formica-database"],
    secretary: ["formica-database"],
    outer: ["formica-database-outer"],
    meta: ["formica-database"],
  };

  it("let every role but triage scale to zero when it has no work, as the operator's defaults do", () => {
    // 仕事が無ければ 0 まで縮める。bus の SQS を読む triage のほかに、min を書いて Pod を残す役割は置かない。
    for (const agent of all.filter((d) => d.kind === "Agent")) {
      const spec = agent.spec as { role: string; replicas?: { min?: number } };
      // secretary は話す場所の入口を Pod に開くので、triage と同じく残す。
      if (spec.role !== "triage" && spec.role !== "secretary") expect(spec.replicas?.min ?? 0, spec.role).toBe(0);
    }
  });

  it("let only the Outer improver own the configuration versions, and the builder write only its own sessions", () => {
    const agents = all.filter((d) => d.kind === "Agent");
    expect(agents).toHaveLength(9);
    for (const agent of agents) {
      const spec = agent.spec as { role: string; secretNames?: string[]; env?: { name: string; value: string }[] };
      // Pod が読むのは、役割の既定の ConfigMap に Agent の env を重ねたもの。Secret は Agent が書かなければ operator の既定を使う。
      const defaults = (find("ConfigMap", `formica-role-${spec.role}`, "formica")?.data ?? {}) as Record<string, string>;
      const env = { ...defaults, ...Object.fromEntries((spec.env ?? []).map((e) => [e.name, e.value])) } as Record<string, string | undefined>;
      spec.secretNames ??= defaultSecrets[spec.role];
      expect(env.FORMICA_CONFIGS_SCHEMA, spec.role).toBe("formica_configs");
      if (spec.role === "outer") {
        expect(spec.secretNames).toEqual(["formica-database-outer"]);
        expect(env.FORMICA_CONFIGS_READERS).toBe("formica_app,formica_builder");
      } else if (spec.role === "builder") {
        // builder は Meta が自動で merge できるコードを動かすので、builder の session の行だけを書ける利用者でつなぐ。
        expect(spec.secretNames).toEqual(["formica-database-builder"]);
        expect(env.FORMICA_MIGRATE).toBe("false");
      } else if (spec.role === "judge" || spec.role === "qa") {
        // 固定層の evaluator のイメージは harness と commit が違うので、本番の schema の形も権限も入れない。
        expect(env.FORMICA_MIGRATE, spec.role).toBe("false");
        expect(env.FORMICA_CONFINE_BUILDER, spec.role).toBeUndefined();
        expect(env.FORMICA_SHARE_SCHEMA_WITH, spec.role).toBeUndefined();
        expect(spec.secretNames, spec.role).not.toContain("formica-database-builder");
      } else {
        expect(spec.secretNames, spec.role).not.toContain("formica-database-builder");
        expect(env.FORMICA_CONFINE_BUILDER, spec.role).toBe("formica_builder");
        expect(spec.secretNames, spec.role).not.toContain("formica-database-outer");
        expect(env.FORMICA_CONFIGS_READERS, spec.role).toBeUndefined();
      }
    }
  });

  it("let every Pod that mounts a secret as a non-root user read it through its fsGroup", () => {
    // 秘密のファイルは root の持ち物で 0400 なので、fsGroup が無いと非 root の利用者は読めず、mock は空のトークンで動いてしまう。
    for (const doc of all.filter((d) => d.kind === "Deployment" || d.kind === "Job")) {
      const pod = (doc.spec as { template?: { spec?: { securityContext?: { runAsUser?: number; fsGroup?: number }; volumes?: { secret?: unknown; projected?: unknown }[] } } } | undefined)?.template?.spec;
      if (pod === undefined) continue;
      const mountsSecret = (pod.volumes ?? []).some((v) => v.secret !== undefined || v.projected !== undefined);
      if (mountsSecret && pod.securityContext?.runAsUser !== undefined && pod.securityContext.runAsUser !== 0) {
        expect(pod.securityContext.fsGroup, `${doc.kind} ${doc.metadata?.name}`).toBe(pod.securityContext.runAsUser);
      }
    }
  });

  it("let the VPC's DNS answer every name the registry proxy lets the sandbox reach, including where proxy.golang.org sends module zips", () => {
    const conf = String((find("ConfigMap", "formica-registry-proxy", "formica-registry-proxy") as { data: Record<string, string> }).data["squid.conf"]);
    const names = /acl registries dstdomain -n (.+)/.exec(conf)![1]!.trim().split(/\s+/);
    expect(names).toContain("storage.googleapis.com");
    const variables = readFileSync(fileURLToPath(new URL("../../terraform/variables.tf", import.meta.url)), "utf8");
    const allowed = /variable "allowed_domains"[\s\S]*?default = \[([\s\S]*?)\n {2}\]/.exec(variables)![1]!;
    for (const name of names) expect(allowed, name).toContain(name.startsWith(".") ? `"*${name}."` : `"${name}."`);
  });

  it("keep the registry proxy off private and link-local destinations and IP literals, before any name is allowed", () => {
    const conf = String((find("ConfigMap", "formica-registry-proxy", "formica-registry-proxy") as { data: Record<string, string> }).data["squid.conf"]);
    const private_ = /acl private_dst dst (.+)/.exec(conf)![1]!.trim().split(/\s+/);
    for (const cidr of ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "127.0.0.0/8", "fc00::/7", "fe80::/10"]) expect(private_, cidr).toContain(cidr);
    expect(conf).toMatch(/acl ip_literal dstdom_regex -n /);
    const access = conf.split("\n").filter((l) => l.startsWith("http_access "));
    const at = (rule: string) => access.indexOf(rule);
    expect(at("http_access deny ip_literal")).toBeGreaterThanOrEqual(0);
    expect(at("http_access deny private_dst")).toBeGreaterThanOrEqual(0);
    expect(at("http_access deny ip_literal")).toBeLessThan(at("http_access allow registries"));
    expect(at("http_access deny private_dst")).toBeLessThan(at("http_access allow registries"));
    expect(access.at(-1)).toBe("http_access deny all");
    // NetworkPolicy の側でも、proxy が外へ出る 443 から VPC の中と link-local を外す。
    const policy = find("NetworkPolicy", "formica-registry-proxy", "formica-registry-proxy") as { spec: { egress: { to?: { ipBlock?: { cidr: string; except?: string[] } }[]; ports?: { port: number }[] }[] } };
    const https = policy.spec.egress.filter((r) => r.ports?.some((p) => p.port === 443));
    expect(https).toHaveLength(1);
    expect(https[0]!.to).toEqual([{ ipBlock: { cidr: "0.0.0.0/0", except: ["${VPC_CIDR}", "169.254.0.0/16"] } }]);
  });

  it("let the roles' IAM policy call every model the Agents and the evaluation name, and no other", () => {
    const variables = readFileSync(fileURLToPath(new URL("../../terraform/variables.tf", import.meta.url)), "utf8");
    const allowed = JSON.parse(/variable "allowed_models"[\s\S]*?default\s+= (\[[^\]]*\])/.exec(variables)![1]!) as string[];
    const used = new Set<string>();
    for (const agent of all.filter((d) => d.kind === "Agent")) {
      const spec = agent.spec as { model?: { modelId: string }; smallModel?: { modelId: string } };
      for (const model of [spec.model, spec.smallModel]) if (model !== undefined) used.add(model.modelId);
    }
    for (const match of readFileSync(join(deploy, "jobs/evaluation.yaml"), "utf8").matchAll(/"modelId": "([^"]+)"/g)) used.add(match[1]!);
    expect(used.size).toBeGreaterThan(0);
    for (const model of used) expect(allowed, model).toContain(model);
    // 使わないモデルを許したままにしない。
    for (const model of allowed) expect([...used], model).toContain(model);
    const iam = readFileSync(fileURLToPath(new URL("../../terraform/iam.tf", import.meta.url)), "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(iam).not.toContain("foundation-model/*");
    expect(iam).not.toContain("inference-profile/*");
  });

  it("record the VPC's traffic and DNS queries in encrypted log groups that expire", () => {
    const network = readFileSync(fileURLToPath(new URL("../../terraform/network.tf", import.meta.url)), "utf8");
    const block = (type: string, name: string) => new RegExp(`resource "${type}" "${name}" \\{([\\s\\S]*?)\\n\\}`).exec(network)?.[1] ?? "";
    // 断った通信だけでなく通した通信も残し、proxy や NetworkPolicy を抜けて出ていった通信を追えるようにする。
    expect(block("aws_flow_log", "vpc")).toMatch(/traffic_type\s+= "ALL"/);
    expect(block("aws_flow_log", "vpc")).toMatch(/vpc_id\s+= aws_vpc\.this\.id/);
    expect(block("aws_route53_resolver_query_log_config_association", "this")).toMatch(/resource_id\s+= aws_vpc\.this\.id/);
    for (const group of ["flow", "dns_queries"]) {
      expect(block("aws_cloudwatch_log_group", group), group).toMatch(/retention_in_days = var\.traffic_log_retention_days/);
      expect(block("aws_cloudwatch_log_group", group), group).toMatch(/kms_key_id\s+= aws_kms_key\.this\.arn/);
    }
  });

  it("bound the connections of the users whose code nobody reviews, so they cannot use up Aurora for production", () => {
    const sql = readFileSync(join(deploy, "database/roles.sql"), "utf8");
    const limit = Number(/WHEN 'formica_builder' THEN (\d+) WHEN 'formica_candidate' THEN 40 ELSE -1 END/.exec(sql)?.[1]);
    // builder の上限は、builder の Agent の Pod の上限と、入れ替えの間に一つ多く立つ分の接続をまかなう。足りないと、正しい builder の
    // コードでも接続を断られ、lease を失って作業が止まる。
    const builder = all.find((d) => d.kind === "Agent" && (d.spec as { role: string }).role === "builder")!.spec as { replicas?: { max?: number } };
    expect(limit).toBeGreaterThanOrEqual(20 * ((builder.replicas?.max ?? 10) + 1));
  });

  it("bound from outside the process the sandboxes that code nobody reviews can claim", () => {
    const sandboxes = (JSON.parse(readFileSync(fileURLToPath(new URL("../../fixed-layer/examples/rules.json", import.meta.url)), "utf8")) as { scaling: { sandboxes: number; builderShare?: number } }).scaling;
    for (const namespace of ["formica-sandbox", "formica-evaluation-sandbox"]) {
      const hard = (find("ResourceQuota", "formica-sandbox-limits", namespace) as { spec: { hard: Record<string, string> } } | undefined)?.spec.hard;
      expect(Number(hard?.pods)).toBe(Math.floor(sandboxes.sandboxes * (sandboxes.builderShare ?? 0.5)));
      expect(Number(hard?.["count/sandboxclaims.extensions.agents.x-k8s.io"])).toBeGreaterThan(0);
      expect(Number(hard?.persistentvolumeclaims)).toBeGreaterThan(0);
    }
  });

  it("never print the database users' passwords in the setup Job's log", () => {
    const sql = readFileSync(join(deploy, "database/setup.sql"), "utf8");
    const lines = sql.split("\n");
    const off = lines.indexOf("\\o /dev/null");
    const on = lines.indexOf("\\o");
    expect(off).toBeGreaterThanOrEqual(0);
    lines.forEach((line, i) => {
      if (/set_config\(.*password/.test(line)) expect(i > off && i < on, line).toBe(true);
    });
  });

  it("keep Aurora's admin secret out of formica's namespaces and let each secret store serve only its own namespaces", () => {
    const stores: Record<string, string[]> = {};
    for (const d of all.filter((x) => x.kind === "ClusterSecretStore")) {
      stores[d.metadata?.name ?? ""] = ((d.spec as { conditions?: { namespaces: string[] }[] }).conditions ?? []).flatMap((c) => c.namespaces);
    }
    expect(stores["formica-database-admin"]).toEqual(["formica-database"]);
    expect(stores.formica).not.toContain("formica-database");
    for (const doc of all.filter((d) => d.kind === "ExternalSecret")) {
      const store = (doc.spec as { secretStoreRef: { name: string } }).secretStoreRef.name;
      expect(stores[store], `${doc.metadata?.name} in ${doc.metadata?.namespace}`).toContain(doc.metadata?.namespace);
      if (JSON.stringify(doc).includes("DATABASE_ADMIN_SECRET")) expect(doc.metadata?.namespace).toBe("formica-database");
    }
  });

  it("let the database job trust Aurora only after checking its certificate and name", () => {
    const job = JSON.stringify(find("Job", "formica-database-roles", "formica-database"));
    expect(job).toContain("sslmode=verify-full sslrootcert=/etc/formica-database-ca/rds-ca.pem");
    expect(readFileSync(join(deploy, "database/rds-ca.pem"), "utf8")).toMatch(/BEGIN CERTIFICATE/);
  });

  it("pin the image of the sandbox's only way out by digest, on an LTS base", () => {
    const proxy = JSON.stringify(find("Deployment", "formica-registry-proxy"));
    expect(proxy).toMatch(/"image":"ubuntu\/squid:[\d.]+-24\.04_\w+@sha256:[0-9a-f]{64}"/);
  });

  it("give the operator rights only in the formica namespace", () => {
    expect(all.filter((d) => (d.kind === "ClusterRole" || d.kind === "ClusterRoleBinding") && d.metadata?.name === "formica-operator")).toEqual([]);
    expect(find("Role", "formica-operator", "formica")).toBeDefined();
    expect(find("RoleBinding", "formica-operator", "formica")).toBeDefined();
  });

  it("keep no sandbox waiting, so the sandbox nodes can scale to zero", () => {
    const pools = all.filter((d) => d.kind === "SandboxWarmPool");
    expect(pools.length).toBeGreaterThan(0);
    for (const pool of pools) expect((pool.spec as { replicas: number }).replicas, pool.metadata?.namespace).toBe(0);
  });

  it("define the StorageClass every sandbox workspace asks for", () => {
    const classes = new Set(all.filter((d) => d.kind === "StorageClass").map((d) => d.metadata?.name));
    const asked = all
      .filter((d) => d.kind === "SandboxTemplate")
      .flatMap((d) => ((d.spec as { volumeClaimTemplates?: { spec: { storageClassName: string } }[] }).volumeClaimTemplates ?? []).map((v) => v.spec.storageClassName));
    expect(asked.length).toBeGreaterThan(0);
    for (const name of asked) expect(classes.has(name), name).toBe(true);
    expect(find("StorageClass", "gp3")).toMatchObject({ provisioner: "ebs.csi.eks.amazonaws.com", parameters: { encrypted: "true" }, volumeBindingMode: "WaitForFirstConsumer" });
  });

  it("run heavy sandboxes in Nitro Sandbox without any credential", () => {
    const template = find("SandboxTemplate", "node-toolchain", "formica-sandbox") as { spec: { podTemplate: { spec: Record<string, unknown> } } };
    const pod = template.spec.podTemplate.spec;
    expect(pod.runtimeClassName).toBe("isolated-sandbox");
    // node は EKS Auto Mode が出し、Nitro Sandbox を動かせる node への載せ方は RuntimeClass が決める。NetworkPolicy は Auto Mode の
    // ConfigMap で効かせる。
    expect(find("ConfigMap", "amazon-vpc-cni", "kube-system")).toMatchObject({ data: { "enable-network-policy-controller": "true" } });
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(find("ServiceAccount", "formica-sandbox")?.automountServiceAccountToken).toBe(false);
    expect(JSON.stringify(pod)).not.toMatch(/secretKeyRef|"secret":|projected/);
  });

  const sandboxNamespaces = ["formica-sandbox", "formica-judge-sandbox", "formica-meta-sandbox", "formica-evaluation-sandbox", "formica-scorer-sandbox"];
  type SandboxPod = {
    containers: { securityContext: Record<string, unknown> & { capabilities: { drop: string[] } }; resources: { requests: Record<string, string>; limits: Record<string, string> }; volumeMounts: { name: string; mountPath: string }[] }[];
    volumes: { name: string; emptyDir?: { sizeLimit: string }; hostPath?: unknown }[];
  };
  const sandboxPod = (ns: string) => (find("SandboxTemplate", "node-toolchain", ns) as { spec: { podTemplate: { spec: SandboxPod } } }).spec.podTemplate.spec;

  it("give every sandbox a read-only image, and writable room only on the workspace and bounded emptyDirs", () => {
    for (const ns of sandboxNamespaces) {
      const pod = sandboxPod(ns);
      const container = pod.containers[0]!;
      expect(container.securityContext.readOnlyRootFilesystem, ns).toBe(true);
      // sandboxd、作業ツリーの bundle、rig の log、ブラウザは /tmp に、package manager の cache と git の設定は HOME に書く。
      const mounts = Object.fromEntries(container.volumeMounts.map((m) => [m.mountPath, m.name]));
      expect(mounts, ns).toEqual({ "/workspace": "workspace", "/tmp": "tmp", "/var/tmp": "var-tmp", "/home/sandbox": "home" });
      const sizes = Object.fromEntries(pod.volumes.map((v) => [v.name, v.emptyDir?.sizeLimit]));
      expect(sizes, ns).toEqual({ tmp: "6Gi", "var-tmp": "1Gi", home: "8Gi" });
      // emptyDir の合計は container の ephemeral-storage の上限に収まる。
      const gi = (v: string) => Number(v.replace(/Gi$/, ""));
      expect(Object.values(sizes).reduce((a, v) => a + gi(v!), 0)).toBeLessThanOrEqual(gi(container.resources.limits["ephemeral-storage"]!));
    }
    // イメージの HOME は emptyDir で覆う場所と同じ。
    expect(readFileSync(fileURLToPath(new URL("../../images/sandbox/Dockerfile", import.meta.url)), "utf8")).toMatch(/^ENV HOME=\/home\/sandbox$/m);
  });

  it("bound every sandbox's CPU, memory and node disk, in the template and in each namespace's LimitRange", () => {
    for (const ns of sandboxNamespaces) {
      const { resources } = sandboxPod(ns).containers[0]!;
      // memory は、CLI が資料を build し、製品とブラウザが動いたままでも足りるだけ。4Gi では slidev-spot の #51 で sandbox が落ちた。
      expect(resources.requests, ns).toEqual({ cpu: "1", memory: "3Gi", "ephemeral-storage": "4Gi" });
      expect(resources.limits, ns).toEqual({ cpu: "4", memory: "8Gi", "ephemeral-storage": "16Gi" });
      const range = find("LimitRange", "formica-sandbox-limits", ns) as { spec: { limits: { type: string; max?: Record<string, string>; default?: Record<string, string>; defaultRequest?: Record<string, string> }[] } } | undefined;
      const container = range?.spec.limits.find((l) => l.type === "Container");
      // 雛形の値が LimitRange の上限を越えると、claim の Pod は立たない。
      expect(container?.max, ns).toEqual(resources.limits);
      expect(container?.default, ns).toEqual(resources.limits);
      expect(container?.defaultRequest, ns).toEqual(resources.requests);
      const pvc = range?.spec.limits.find((l) => l.type === "PersistentVolumeClaim");
      const workspace = (find("SandboxTemplate", "node-toolchain", ns) as { spec: { volumeClaimTemplates: { spec: { resources: { requests: { storage: string } } } }[] } }).spec.volumeClaimTemplates[0]!;
      expect(pvc?.max?.storage, ns).toBe(workspace.spec.resources.requests.storage);
    }
  });

  it("refuse any pod in a sandbox namespace that leaves Nitro Sandbox, runs as root, keeps capabilities, writes its image, or reaches the host", () => {
    const policy = find("ValidatingAdmissionPolicy", "formica-sandbox-pods") as { spec: { failurePolicy: string; matchConditions?: unknown; matchConstraints: { resourceRules: { operations: string[]; resources: string[] }[] }; validations: { expression: string }[] } };
    expect(policy.spec.failurePolicy).toBe("Fail");
    // 作る利用者を問わない。agent-sandbox の controller が作る Pod も同じ形を求める。
    expect(policy.spec.matchConditions).toBeUndefined();
    expect(policy.spec.matchConstraints.resourceRules).toEqual([
      { apiGroups: [""], apiVersions: ["*"], operations: ["CREATE"], resources: ["pods"] },
      { apiGroups: [""], apiVersions: ["*"], operations: ["UPDATE"], resources: ["pods/ephemeralcontainers"] },
    ]);
    const rules = policy.spec.validations.map((v) => v.expression).join("\n");
    for (const needle of [
      "object.spec.runtimeClassName == 'isolated-sandbox'",
      "object.spec.securityContext.runAsNonRoot == true",
      "c.securityContext.allowPrivilegeEscalation == false",
      "c.securityContext.readOnlyRootFilesystem == true",
      "'ALL' in c.securityContext.capabilities.drop",
      "size(c.securityContext.capabilities.add) == 0",
      "object.spec.hostNetwork == false",
      "object.spec.hostPID == false",
      "object.spec.hostIPC == false",
      "!has(v.hostPath)",
      "size(object.spec.ephemeralContainers) == 0",
    ]) expect(rules, needle).toContain(needle);
    const binding = find("ValidatingAdmissionPolicyBinding", "formica-sandbox-pods") as { spec: { policyName: string; validationActions: string[]; matchResources: { namespaceSelector: { matchExpressions: { values: string[] }[] } } } };
    expect(binding.spec.validationActions).toEqual(["Deny"]);
    expect(binding.spec.matchResources.namespaceSelector.matchExpressions[0]!.values.sort()).toEqual([...sandboxNamespaces].sort());
    // formica の雛形は、この policy が求める形をすべて満たす。
    for (const ns of sandboxNamespaces) {
      const pod = sandboxPod(ns) as SandboxPod & { runtimeClassName: string; securityContext: { runAsNonRoot: boolean } };
      expect(pod.runtimeClassName).toBe("isolated-sandbox");
      expect(pod.securityContext.runAsNonRoot).toBe(true);
      expect(pod.containers[0]!.securityContext).toMatchObject({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
      expect(pod.volumes.some((v) => v.hostPath !== undefined)).toBe(false);
    }
  });

  it("let no sandbox reach the node's metadata service or Pod Identity agent, IPv4 or IPv6", () => {
    // guest の中で答える IMDS は NetworkPolicy の外にある。node の IMDS と Pod Identity の agent への道は、egress で許さない。
    for (const ns of sandboxNamespaces) {
      const policies = all.filter((d) => d.kind === "NetworkPolicy" && d.metadata?.namespace === ns);
      expect(policies.length, ns).toBeGreaterThan(0);
      for (const p of policies) {
        const text = JSON.stringify(p.spec);
        expect(text, `${ns}/${p.metadata?.name}`).not.toMatch(/169\.254\.|fd00:ec2|0\.0\.0\.0\/0|::\/0/);
      }
    }
  });

  it("let the operator only list and delete sandbox claims in the sandbox namespaces", () => {
    for (const ns of sandboxNamespaces) {
      const role = find("Role", "formica-operator", ns) as unknown as { rules: unknown[] } | undefined;
      expect(role?.rules, ns).toEqual([{ apiGroups: ["extensions.agents.x-k8s.io"], resources: ["sandboxclaims"], verbs: ["delete", "list"] }]);
      const binding = find("RoleBinding", "formica-operator", ns) as unknown as { subjects: { name: string; namespace: string }[] } | undefined;
      expect(binding?.subjects, ns).toEqual([{ kind: "ServiceAccount", name: "formica-operator", namespace: "formica" }]);
    }
  });

  it("let sandboxes reach only DNS and the package registry proxy", () => {
    const policy = find("NetworkPolicy", "sandbox-isolation", "formica-sandbox") as { spec: { ingress: unknown[]; egress: { to: { podSelector?: { matchLabels: Record<string, string> }; ipBlock?: { cidr: string } }[] }[] } };
    expect(policy.spec.ingress).toEqual([]);
    const targets = policy.spec.egress.flatMap((rule) => rule.to.map((to) => to.ipBlock?.cidr ?? to.podSelector?.matchLabels));
    expect(targets).toEqual(["${KUBE_DNS_IP}/32", { "app.kubernetes.io/name": "formica-registry-proxy" }]);
    // proxy は外に出られるので、sandbox の namespace の exec が届かない別の namespace に置き、そこには誰の権限も与えない。
    expect(find("Deployment", "formica-registry-proxy")?.metadata?.namespace).toBe("formica-registry-proxy");
    expect(all.filter((d) => /RoleBinding$/.test(d.kind ?? "") && d.metadata?.namespace === "formica-registry-proxy")).toEqual([]);
  });

  it("give the evaluation jobs their own sandboxes, shaped like production's, and keep them out of production's", () => {
    const template = (ns: string) => (find("SandboxTemplate", "node-toolchain", ns) as { spec: unknown } | undefined)?.spec;
    expect(template("formica-evaluation-sandbox")).toEqual(template("formica-sandbox"));
    expect(template("formica-scorer-sandbox")).toEqual(template("formica-sandbox"));
    expect(template("formica-judge-sandbox")).toEqual(template("formica-sandbox"));
    expect(template("formica-meta-sandbox")).toEqual(template("formica-sandbox"));
    // 流す Job と採点する Job は、互いの sandbox の namespace に何もできない。
    // operator の claim の後片付けの binding は、下の試験が別に確かめる。
    // operator は、固定層の stop.all が入ったときに役割の sandbox の claim を探して消すことだけができる。ほかの部品の数には入れない。
    const bound = (ns: string) => all.filter((d) => d.kind === "RoleBinding" && d.metadata?.namespace === ns).flatMap((d) => (d as unknown as { subjects: { name: string }[] }).subjects.map((x) => x.name));
    const subjects = (ns: string) => bound(ns).filter((name) => name !== "formica-operator");
    for (const ns of ["formica-sandbox", "formica-judge-sandbox", "formica-meta-sandbox"]) {
      expect(bound(ns), ns).toContain("formica-operator");
      const role = find("Role", "formica-operator", ns) as unknown as { rules: { resources: string[]; verbs: string[] }[] };
      expect(role.rules, ns).toEqual([{ apiGroups: ["extensions.agents.x-k8s.io"], resources: ["sandboxclaims"], verbs: ["delete", "list"] }]);
    }
    expect(subjects("formica-evaluation-sandbox")).toEqual(["formica-evaluation-runner", "formica-evaluation-scorer"]);
    // 採点する Job が流す側の namespace でできるのは、残った claim を探して消すことだけ。
    const cleanup = find("Role", "formica-evaluation-sandbox-cleanup", "formica-evaluation-sandbox") as unknown as { rules: { resources: string[]; verbs: string[] }[] };
    expect(cleanup.rules).toEqual([{ apiGroups: ["extensions.agents.x-k8s.io"], resources: ["sandboxclaims"], verbs: ["list", "delete"] }]);
    // 採点する側の namespace でも、前の回が残した claim を探して消せる。
    const scorerUser = find("Role", "formica-sandbox-user", "formica-scorer-sandbox") as unknown as { rules: { resources: string[]; verbs: string[] }[] };
    expect(scorerUser.rules.find((r) => r.resources.includes("sandboxclaims"))?.verbs).toContain("list");
    expect(subjects("formica-scorer-sandbox")).toEqual(["formica-evaluation-scorer"]);
    // 本番の judge の sandbox には judge だけが触れ、builder の sandbox には judge も触れない。
    expect(subjects("formica-judge-sandbox")).toEqual(["formica-judge"]);
    expect(subjects("formica-sandbox")).not.toContain("formica-judge");
    // Meta の sandbox にも Meta だけが触れ、builder の sandbox の namespace では Meta も何もしない。
    expect(subjects("formica-meta-sandbox")).toEqual(["formica-meta"]);
    expect(subjects("formica-sandbox")).toEqual(["formica-builder"]);
    // 評価の sandbox は package registry の proxy にも出られない。
    for (const ns of ["formica-evaluation-sandbox", "formica-scorer-sandbox"]) {
      expect(JSON.stringify(find("NetworkPolicy", "sandbox-isolation", ns)), ns).not.toContain("formica-registry-proxy");
    }
    expect(JSON.stringify(find("NetworkPolicy", "formica-registry-proxy", "formica-registry-proxy"))).not.toMatch(/formica-(evaluation|scorer)-sandbox/);
    // 評価の sandbox は proxy を使わないので、DNS にも出さない。名前の問い合わせに載せて外へ書き出せないようにする。
    for (const ns of ["formica-evaluation-sandbox", "formica-scorer-sandbox"]) {
      expect((find("NetworkPolicy", "sandbox-isolation", ns) as { spec: { egress: unknown[] } }).spec.egress, ns).toEqual([]);
    }
    for (const ns of ["formica-sandbox", "formica-evaluation-sandbox", "formica-scorer-sandbox", "formica-judge-sandbox", "formica-meta-sandbox"]) {
      expect((find("NetworkPolicy", "default-deny-egress", ns) as { spec: unknown } | undefined)?.spec, ns).toEqual({ podSelector: {}, policyTypes: ["Egress"], egress: [] });
    }
    const bindings = all.filter((d) => d.kind === "RoleBinding" && d.metadata?.namespace === "formica-sandbox");
    for (const binding of bindings) {
      expect(JSON.stringify(binding), binding.metadata?.name).not.toContain("formica-evaluation");
    }
    const config = (find("ConfigMap", "formica-evaluation") as { data: Record<string, string> }).data;
    expect(config.FORMICA_SANDBOX_NAMESPACE).toBe("formica-evaluation-sandbox");
  });

  it("keep every pod in the formica namespace off the internet, except the MCP proxy that holds the upstream tokens", () => {
    const policy = find("NetworkPolicy", "default-egress", "formica") as { spec: { podSelector: unknown; egress: { to?: { ipBlock?: { cidr: string } }[] }[] } };
    expect(policy.spec.podSelector).toEqual({});
    for (const rule of policy.spec.egress) expect(rule.to, JSON.stringify(rule)).toBeDefined();
    const open = all.filter((d) => d.kind === "NetworkPolicy" && d.metadata?.namespace === "formica" && JSON.stringify((d.spec as { egress?: { to?: unknown }[] }).egress ?? []).includes('"ports"') && ((d.spec as { egress?: { to?: unknown }[] }).egress ?? []).some((r) => r.to === undefined));
    expect(open.map((d) => d.metadata?.name)).toEqual(["formica-mcp-proxy-egress"]);
  });

  it("let every role's harness reach the credential proxy, the only way it can speak to GitHub and Slack", () => {
    const egress = find("NetworkPolicy", "default-egress", "formica") as { spec: { egress: { to: { podSelector?: { matchLabels: Record<string, string> } }[]; ports?: { port: number }[] }[] } };
    const toProxy = egress.spec.egress.filter((r) => r.to.some((t) => t.podSelector?.matchLabels["app.kubernetes.io/name"] === "formica-credentials"));
    expect(toProxy.map((r) => r.ports?.map((p) => p.port))).toEqual([[8080]]);
    const ingress = find("NetworkPolicy", "formica-credentials", "formica") as { spec: { ingress: { ports?: { port: number }[] }[] } };
    expect(ingress.spec.ingress.flatMap((r) => r.ports?.map((p) => p.port) ?? [])).toContain(8080);
  });

  it("let every role that drives a sandbox open the websocket exec, which the API server checks with both get and create", () => {
    const roles = all.filter((d) => d.kind === "Role" && JSON.stringify(d).includes("pods/exec"));
    expect(roles.length).toBeGreaterThanOrEqual(5);
    for (const role of roles) {
      const rules = (role as unknown as { rules: { resources: string[]; verbs: string[] }[] }).rules.filter((r) => r.resources.includes("pods/exec"));
      for (const rule of rules) expect([...rule.verbs].sort(), `${role.metadata?.namespace}/${role.metadata?.name}`).toEqual(["create", "get"]);
    }
  });

  it("keep the mock GitHub's issues and git history on a volume, so a new pod does not reuse issue numbers formica remembers", () => {
    const deployment = find("Deployment", "mock-github", "formica-mocks") as { spec: { strategy?: { type: string }; template: { spec: { containers: { env: { name: string; value: string }[]; volumeMounts: { name: string; mountPath: string }[] }[]; volumes: { name: string; persistentVolumeClaim?: { claimName: string } }[] } } } };
    const container = deployment.spec.template.spec.containers[0]!;
    const dir = container.env.find((e) => e.name === "FORMICA_MOCK_STATE_DIR")?.value;
    expect(container.volumeMounts.find((m) => m.mountPath === dir)?.name).toBe("state");
    expect(deployment.spec.template.spec.volumes.find((v) => v.name === "state")?.persistentVolumeClaim?.claimName).toBe("mock-github-state");
    expect(find("PersistentVolumeClaim", "mock-github-state", "formica-mocks")).toBeDefined();
    expect(deployment.spec.strategy?.type).toBe("Recreate");
  });

  it("let formica's pods reach only Temporal's frontend, never the internal frontend that grants admin, and keep sandboxes out", () => {
    const ingress = find("NetworkPolicy", "temporal-ingress", "temporal") as { spec: { ingress: { from: { namespaceSelector?: { matchLabels: Record<string, string> }; podSelector?: unknown }[]; ports?: { port: number }[] }[] } };
    const outside = ingress.spec.ingress.filter((rule) => rule.from.some((f) => f.namespaceSelector !== undefined));
    expect(outside.map((r) => [r.from[0]!.namespaceSelector!.matchLabels["kubernetes.io/metadata.name"], r.ports?.map((p) => p.port)])).toEqual([["formica", [7233]]]);
    const egress = find("NetworkPolicy", "default-egress", "formica") as { spec: { egress: { to: { namespaceSelector?: { matchLabels: Record<string, string> } }[]; ports?: { port: number }[] }[] } };
    const toTemporal = egress.spec.egress.filter((r) => r.to.some((t) => t.namespaceSelector?.matchLabels["kubernetes.io/metadata.name"] === "temporal"));
    expect(toTemporal.map((r) => r.ports?.map((p) => p.port))).toEqual([[7233]]);
    // dispatcher は Temporal の server が確かめる audience の token で名乗る。
    const dispatcher = find("Deployment", "formica-dispatcher", "formica") as { spec: { template: { spec: { volumes: { projected?: { sources: { serviceAccountToken?: { audience: string } }[] } }[] } } } };
    expect(dispatcher.spec.template.spec.volumes.flatMap((v) => v.projected?.sources.map((src) => src.serviceAccountToken?.audience) ?? [])).toEqual(["formica-temporal"]);
  });

  it("let the operator touch only the permissions ConfigMap in the Temporal namespace, never the server's own config", () => {
    const role = find("Role", "formica-operator", "temporal") as { rules: { resources: string[]; verbs: string[]; resourceNames?: string[] }[] };
    for (const rule of role.rules) {
      expect(rule.resourceNames, rule.verbs.join(",")).toEqual(["formica-temporal-permissions"]);
      // create は名前で絞れないので与えず、ConfigMap は manifest が先に置く。
      expect(rule.verbs).not.toContain("create");
      expect(rule.verbs).not.toContain("delete");
      expect(rule.verbs).not.toContain("list");
    }
    const permissions = find("ConfigMap", "formica-temporal-permissions", "temporal") as { data?: unknown } | undefined;
    expect(permissions).toBeDefined();
    expect(permissions?.data).toBeUndefined();
  });

  it("declare the operators' identity for Temporal as a ServiceAccount no pod uses", () => {
    const ops = find("ServiceAccount", "formica-ops", "formica") as { automountServiceAccountToken?: boolean };
    expect(ops.automountServiceAccountToken).toBe(false);
    for (const d of all.filter((x) => x.kind === "Deployment")) {
      expect((d.spec as { template: { spec: { serviceAccountName?: string } } }).template.spec.serviceAccountName, d.metadata?.name).not.toBe("formica-ops");
    }
  });

  it("run every Temporal service twice and let a node drain stop only one at a time", () => {
    const values = parseAllDocuments(readFileSync(join(deploy, "../tools/install/temporal-values.yaml"), "utf8"))[0]!.toJSON() as { server: Record<string, unknown> & { replicaCount?: number } };
    expect(values.server.replicaCount).toBe(2);
    // 一つの namespace の要求の数を絞り、一つの役割が workflow を大量に始めてほかの役割を止めないようにする。
    const dynamic = (values.server as { dynamicConfig?: Record<string, { value: unknown }[]> }).dynamicConfig ?? {};
    expect(dynamic["frontend.namespaceRPS"]?.[0]?.value).toBe(100);
    // 本番の Temporal でも、作業の session をリポジトリごとに公平に配る。
    expect(dynamic["matching.enableFairness"]?.[0]?.value).toBe(true);
    for (const service of ["frontend", "internal-frontend", "history", "matching", "worker"]) {
      const settings = values.server[service] as { replicaCount?: number; podDisruptionBudget?: { maxUnavailable?: number } };
      expect(settings.replicaCount ?? values.server.replicaCount, service).toBeGreaterThanOrEqual(2);
      expect(settings.podDisruptionBudget?.maxUnavailable, service).toBe(1);
    }
  });

  it("run two dispatchers, so a node going away does not stop every session's workflow", () => {
    const dispatcher = find("Deployment", "formica-dispatcher", "formica") as { spec: { replicas: number } };
    expect(dispatcher.spec.replicas).toBe(2);
  });

  it("register the search attributes in every role's namespace, and fail until every namespace has all of them", () => {
    const job = find("Job", "formica-temporal-search-attributes", "temporal") as { spec: { template: { spec: { containers: { args: string[] }[] } } } };
    const script = job.spec.template.spec.containers[0]!.args[0]!;
    const roles = all.filter((d) => d.kind === "Agent").map((d) => (d.spec as { role: string }).role).sort();
    expect(script.match(/for role in ([a-z ]+);/)![1]!.split(" ").sort()).toEqual(roles);
    // temporal の CLI の代わりに、list で属性を返す偽物を置いて script を流す。
    const run = (lacking: string) => {
      const bin = mkdtempSync(join(tmpdir(), "fake-temporal-"));
      writeFileSync(
        join(bin, "temporal"),
        `#!/bin/sh\ncase "$*" in *" create "*) exit 1 ;; esac\nns=$(echo "$*" | sed 's/.*--namespace \\([^ ]*\\).*/\\1/')\n[ "$ns" = "${lacking}" ] && { echo "FormicaRole Keyword"; exit 0; }\nprintf 'FormicaRole Keyword\\nFormicaSession Keyword\\nFormicaState Keyword\\nFormicaRepo Keyword\\n'\n`,
      );
      chmodSync(join(bin, "temporal"), 0o755);
      return spawnSync("sh", ["-c", script], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
    };
    expect(run("none").status).toBe(0);
    const failed = run("formica-meta");
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain("formica-meta lacks FormicaSession");
  });

  it("keep Auto Mode from evicting a sandbox in the middle of its work", () => {
    const templates = all.filter((d) => d.kind === "SandboxTemplate");
    expect(templates.length).toBeGreaterThanOrEqual(5);
    for (const t of templates) {
      const annotations = (t.spec as { podTemplate: { metadata?: { annotations?: Record<string, string> } } }).podTemplate.metadata?.annotations;
      expect(annotations?.["karpenter.sh/do-not-disrupt"], `${t.metadata?.namespace}/${t.metadata?.name}`).toBe("true");
      // 組み込みの pool は空いた node を 30 秒で消すので、立ち上がる途中の sandbox の node が消える。待つ pool に載せる。
      const selector = (t.spec as { podTemplate: { spec: { nodeSelector?: Record<string, string> } } }).podTemplate.spec.nodeSelector;
      expect(selector?.["karpenter.sh/nodepool"], `${t.metadata?.namespace}/${t.metadata?.name}`).toBe("formica-sandbox");
    }
    const pool = find("NodePool", "formica-sandbox") as { spec: { disruption: { consolidateAfter: string } } };
    expect(pool.spec.disruption.consolidateAfter).toBe("10m");
  });

  it("reach DNS by the cluster DNS Service IP, since EKS Auto Mode runs DNS on the node and has no kube-dns pod", () => {
    const policies = all.filter((d) => d.kind === "NetworkPolicy");
    const dns = policies.filter((d) => JSON.stringify(d.spec).includes('"port":53'));
    expect(dns.length).toBeGreaterThan(5);
    for (const d of dns) {
      expect(JSON.stringify(d.spec), d.metadata?.name).toContain('"cidr":"${KUBE_DNS_IP}/32"');
      // 大きな答えは TCP に切り替わるので、UDP と TCP の両方を通す。
      expect(JSON.stringify(d.spec), d.metadata?.name).toContain('{"protocol":"TCP","port":53}');
      expect(JSON.stringify(d.spec), d.metadata?.name).not.toContain("kube-dns");
    }
  });

  it("let the evaluation namespace reach only DNS, the Kubernetes API, the VPC's Aurora and AWS endpoints, and Pod Identity", () => {
    const policy = find("NetworkPolicy", "evaluation-isolation", "formica-evaluation") as { spec: { policyTypes: string[]; ingress: unknown[]; egress: { to: { ipBlock?: { cidr: string } }[] }[] } };
    expect(policy.spec.policyTypes).toEqual(["Ingress", "Egress"]);
    expect(policy.spec.ingress).toEqual([]);
    const blocks = policy.spec.egress.flatMap((rule) => rule.to.flatMap((to) => (to.ipBlock === undefined ? [] : [to.ipBlock.cidr])));
    expect(blocks).toEqual(["${KUBE_DNS_IP}/32", "${KUBE_API_IP}/32", "${VPC_CIDR}", "169.254.170.23/32"]);
  });

  it("define every role as an Agent the operator turns into a harness", () => {
    const roles = all.filter((d) => d.kind === "Agent").map((d) => (d.spec as { role: string }).role).sort();
    expect(roles).toEqual(["builder", "judge", "meta", "outer", "planner", "pm", "qa", "secretary", "triage"]);
  });

  it("run every role on Opus 5.5, its reviews and subagents on Haiku 5.5, and keep the long-lived conversations folded with acp-kernel", () => {
    const agents = Object.fromEntries(all.filter((d) => d.kind === "Agent").map((d) => [(d.spec as { role: string }).role, d.spec as { model: { modelId: string }; smallModel?: { modelId: string }; extensions?: string[] }]));
    for (const [role, spec] of Object.entries(agents)) {
      expect(spec.model.modelId, role).toBe("global.anthropic.claude-opus-5-5");
      // 見直しと下調べは何度も呼ぶので、Opus の枠を役割の会話に残すよう軽いモデルで動かす。
      expect(spec.smallModel?.modelId, role).toBe("global.anthropic.claude-haiku-5-5");
    }
    expect(agents.triage!.extensions).toContain("context");
    expect(agents.pm!.extensions).toContain("context");
  });

  it("let the mocks read only their own secret, never a role's GitHub App token or the real webhook secrets", () => {
    for (const doc of all.filter((d) => d.kind === "ExternalSecret" && d.metadata?.namespace === "formica-mocks")) {
      const keys = ((doc.spec as { data: { remoteRef: { key: string } }[] }).data ?? []).map((d) => d.remoteRef.key);
      expect(new Set(keys), doc.metadata?.name).toEqual(new Set(["${NAME}/mocks"]));
    }
  });

  it("read every secret from the instance's own Secrets Manager names, and give the connector the Outlook token", () => {
    const keys = all
      .filter((d) => d.kind === "ExternalSecret")
      .flatMap((d) => {
        const spec = d.spec as { data?: { remoteRef: { key: string } }[]; dataFrom?: { extract: { key: string } }[] };
        return [...(spec.data ?? []).map((x) => x.remoteRef.key), ...(spec.dataFrom ?? []).map((x) => x.extract.key)];
      });
    // RDS の管理者の秘密だけは Terraform の出力の ARN を差し込む。
    expect(keys.filter((k) => k !== "${DATABASE_ADMIN_SECRET}").every((k) => k.startsWith("${NAME}/"))).toBe(true);
    const connector = all.find((d) => d.kind === "Deployment" && d.metadata?.name === "formica-connector");
    expect(JSON.stringify(connector)).toContain('"name":"formica-outlook"');
  });

  it("run judge and QA on the fixed evaluator image, which only the apply role can push", () => {
    for (const agent of all.filter((d) => d.kind === "Agent")) {
      const spec = agent.spec as { role: string; image: string };
      expect(spec.image, spec.role).toBe(["judge", "qa"].includes(spec.role) ? "${IMAGE_EVALUATOR}" : "${IMAGE_HARNESS}");
    }
  });

  it("let the improvement loops start evaluation jobs only in their own namespace, as the runner and the fixed scorer", () => {
    const env = roleEnv;
    for (const role of ["outer", "meta"]) {
      expect(env(role)).toMatchObject({
        FORMICA_JOB_NAMESPACE: "formica-evaluation",
        FORMICA_JOB_SERVICE_ACCOUNT: "formica-evaluation-runner",
        FORMICA_SCORER_SERVICE_ACCOUNT: "formica-evaluation-scorer",
        FORMICA_SCORER_IMAGE: "${IMAGE_EVALUATOR}",
      });
    }
    const launcher = all.find((d) => d.kind === "RoleBinding" && d.metadata?.name === "formica-evaluation-launcher")!;
    expect(launcher.metadata?.namespace).toBe("formica-evaluation");
    expect(all.filter((d) => d.kind === "Role" && JSON.stringify(d).includes('"jobs"')).map((d) => d.metadata?.namespace)).toEqual(["formica-evaluation"]);
    expect(find("ValidatingAdmissionPolicyBinding", "formica-evaluation-jobs")).toBeDefined();
  });

  it("deliver MCP tokens from Secrets Manager to the MCP proxy only", () => {
    const secret = find("ExternalSecret", "formica-mcp") as { spec: { dataFrom: { extract: { key: string } }[] } } | undefined;
    expect(secret?.spec.dataFrom).toEqual([{ extract: { key: "${NAME}/mcp" } }]);
    const users = all.filter((d) => ["Deployment", "Job", "SandboxTemplate"].includes(d.kind ?? "") && JSON.stringify(d).includes('"formica-mcp"'));
    expect(users.map((d) => d.metadata?.name)).toEqual(["formica-mcp-proxy"]);
    for (const agent of all.filter((d) => d.kind === "Agent")) expect((agent.spec as { role: string; secretNames?: string[] }).secretNames ?? defaultSecrets[(agent.spec as { role: string }).role]).not.toContain("formica-mcp");
  });

  it("tell every role and the scorer which repository is formica itself", () => {
    // triage は formica の不具合をここに報告し、builder はここの Issue を製品の仕事として取らない。渡さないと、どちらの決まりも効かない。
    for (const role of ["triage", "pm", "qa", "planner", "builder", "judge", "outer", "meta"]) {
      expect(roleEnv(role).FORMICA_REPO, role).toBe("${FORMICA_REPO}");
    }
    expect((find("ConfigMap", "formica-evaluation") as { data: Record<string, string> }).data.FORMICA_REPO).toBe("${FORMICA_REPO}");
  });

  it("keep every role's GitHub App and Slack secrets in the credential proxy, one directory per role, and never in a role's pod", () => {
    const proxy = find("Deployment", "formica-credentials", "formica") as { spec: { template: { spec: { volumes: { name: string; projected?: { sources: { secret: { name: string } }[] } }[]; containers: { volumeMounts: { name: string; mountPath: string }[] }[] } } } };
    const volumes = proxy.spec.template.spec.volumes;
    const mounts = proxy.spec.template.spec.containers[0]!.volumeMounts;
    // secretary は GitHub と Slack に名乗らない。
    for (const agent of all.filter((d) => d.kind === "Agent" && (d.spec as { role: string }).role !== "secretary")) {
      const spec = agent.spec as { role: string; secretNames?: string[] };
      // 役割の Pod には、GitHub と Slack の秘密をつながない。
      expect((spec.secretNames ?? defaultSecrets[spec.role] ?? []).filter((n) => n.startsWith("formica-github") || n === "formica-slack"), spec.role).toEqual([]);
      expect(roleEnv(spec.role).FORMICA_GITHUB_LOGIN, spec.role).toBe(`\${NAME}-${spec.role}[bot]`);
      expect(roleEnv(spec.role).FORMICA_GITHUB_URL, spec.role).toBe("http://formica-credentials.formica.svc:8080/github");
      // proxy は役割の秘密を、その役割の名前のディレクトリにだけ置く。役割の名乗りでほかの役割の App を使えない。
      expect(volumes.find((v) => v.name === spec.role)?.projected?.sources.map((x) => x.secret.name)[0], spec.role).toBe(`formica-github-${spec.role}`);
      expect(mounts.find((m) => m.name === spec.role)?.mountPath, spec.role).toBe(`/var/run/formica/secrets/${spec.role}`);
      const secret = find("ExternalSecret", `formica-github-${spec.role}`, "formica") as { spec: { data?: unknown[]; dataFrom: { extract: { key: string } }[] } } | undefined;
      expect(secret?.spec.data, spec.role).toBeUndefined();
      expect(secret?.spec.dataFrom.map((d) => d.extract.key), spec.role).toEqual([`\${NAME}/github-${spec.role}`]);
    }
    // Slack の bot の token を持つのは、Slack に書く triage と PM のディレクトリだけ。
    const slack = volumes.filter((v) => (v.projected?.sources ?? []).some((x) => x.secret.name === "formica-slack")).map((v) => v.name);
    expect(slack.sort()).toEqual(["pm", "triage"]);
    // proxy に届くのは役割の harness と、停止スイッチを読む operator だけ。operator は名乗らないので、書き込みも読み取りも通らない。
    const policy = find("NetworkPolicy", "formica-credentials", "formica") as { spec: { ingress: { from: { podSelector: { matchLabels: Record<string, string> } }[] }[] } };
    expect(policy.spec.ingress[0]!.from).toEqual([{ podSelector: { matchLabels: { "app.kubernetes.io/component": "harness" } } }, { podSelector: { matchLabels: { "app.kubernetes.io/name": "formica-operator" } } }]);
    // 採点する Job の App のトークンは、採点する Job の Secret にだけある。
    const users = all.filter((d) => JSON.stringify(d).includes("github-scorer"));
    expect(users.map((d) => `${d.kind}/${d.metadata?.namespace}/${d.metadata?.name}`)).toEqual(["ExternalSecret/formica-evaluation/formica-database"]);
  });
});
