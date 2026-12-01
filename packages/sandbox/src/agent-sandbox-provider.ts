import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ClaimOptions, SandboxHandle, SandboxProvider } from "./provider.ts";

export const CLAIM_GROUP = "extensions.agents.x-k8s.io";
export const SANDBOX_GROUP = "agents.x-k8s.io";
export const API_VERSION = "v1beta1";
/** Agent Sandbox が SandboxClaim に付ける、割り当てた Sandbox の名前の annotation。 */
const POD_NAME_ANNOTATION = "agents.x-k8s.io/pod-name";
/**
 * claim を最後に使った時刻の annotation。取ったときと眠らせたときに書き直す。operator は、この時刻から長く使われていない claim を
 * 残ったものとみなして消す。operator/internal/controller/sandbox_gc.go と同じ名前にする。
 */
export const LAST_USED_ANNOTATION = "formica.dev/last-used";

/** provider が使う Kubernetes の API の範囲。テストでは envtest の API server か偽物を渡す。 */
/** sandbox が割り当てられないまま、これだけ過ぎた claim は、この先も割り当てられないとみなして消す。 */
export const UNASSIGNED_CLAIM_MS = 15 * 60_000;

export interface KubeObjects {
  create(group: string, plural: string, body: object): Promise<void>;
  get(group: string, plural: string, name: string): Promise<KubeObject | undefined>;
  mergePatch(group: string, plural: string, name: string, patch: object): Promise<void>;
  delete(group: string, plural: string, name: string): Promise<void>;
  /** label で選んだ object。後片付けで、ほかの process が取った claim を探すのに使う。 */
  list?(group: string, plural: string, labelSelector: string): Promise<readonly KubeObject[]>;
}

export interface KubeObject {
  readonly metadata: { readonly name: string; readonly generation?: number; readonly annotations?: Readonly<Record<string, string>>; readonly creationTimestamp?: string };
  readonly spec?: Record<string, unknown>;
  readonly status?: {
    readonly sandbox?: { readonly name?: string };
    readonly conditions?: readonly { readonly type: string; readonly status: string; readonly observedGeneration?: number }[];
  };
}

export interface AgentSandboxOptions {
  readonly api: KubeObjects;
  readonly namespace: string;
  /** sandbox の Pod の中で sandboxd が置かれた場所と、作業ディレクトリ。 */
  readonly daemonPath: string;
  readonly workdir: string;
  readonly container: string;
  readonly readyTimeoutMs?: number;
  readonly pollMs?: number;
}

/** key から Kubernetes の名前を作る。DNS の label に使えない文字や長さを避けるため、ハッシュにする。 */
export const claimName = (key: string): string =>
  `formica-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;

/**
 * Agent Sandbox の SandboxClaim で重い sandbox を取る provider。SandboxWarmPool から温めてある Pod を受け取り、
 * Pod には Nitro Sandbox の runtimeClass と、Pod Identity を持たない ServiceAccount が付く (SandboxTemplate の側で決める)。
 * harness は Pod の中の sandboxd を Kubernetes の exec でつなぐので、sandbox の Pod は待ち受けのポートを開かない。
 */
export class AgentSandboxProvider implements SandboxProvider {
  readonly #options: AgentSandboxOptions;

  constructor(options: AgentSandboxOptions) {
    this.#options = options;
  }

  async claim(key: string, options: ClaimOptions): Promise<SandboxHandle> {
    const name = claimName(key);
    const { api } = this.#options;
    if ((await api.get(CLAIM_GROUP, "sandboxclaims", name)) === undefined) {
      await api.create(CLAIM_GROUP, "sandboxclaims", {
        apiVersion: `${CLAIM_GROUP}/${API_VERSION}`,
        kind: "SandboxClaim",
        metadata: {
          name,
          namespace: this.#options.namespace,
          labels: { "app.kubernetes.io/managed-by": "formica", ...options.labels },
          annotations: { "formica.dev/sandbox-key": key, [LAST_USED_ANNOTATION]: new Date().toISOString() },
        },
        spec: {
          warmPoolRef: { name: options.pool },
          // EBS の作業領域を残したまま Pod だけを止められるよう、Sandbox を消す既定にはしない。
          lifecycle: { shutdownPolicy: "Retain" },
        },
      });
    }
    else await this.#touch(name);
    const sandbox = await this.#waitForSandbox(name);
    const current = await api.get(SANDBOX_GROUP, "sandboxes", sandbox);
    if (current?.spec?.operatingMode === "Suspended") {
      await api.mergePatch(SANDBOX_GROUP, "sandboxes", sandbox, { spec: { operatingMode: "Running" } });
    }
    const pod = await this.#waitForPod(sandbox);
    const bridge = fileURLToPath(new URL("./exec-bridge.ts", import.meta.url));
    const { namespace, container, daemonPath, workdir } = this.#options;
    return {
      key,
      claim: name,
      workdir,
      daemonCommand: () => Promise.resolve([process.execPath, bridge, namespace, pod, container, "--", daemonPath]),
    };
  }

  async pause(key: string): Promise<void> {
    const claim = await this.#options.api.get(CLAIM_GROUP, "sandboxclaims", claimName(key));
    if (claim === undefined) return;
    const sandbox = claim.status?.sandbox?.name;
    // claim はあるが sandbox がまだ割り当てられていなければ、眠らせたことにしない。投げれば router は印を残して次の sweep で
    // また試す。黙って返すと印が消え、あとで割り当てられた sandbox は誰にも眠らされずに動き続ける。ただし、割り当てを待つ
    // 期限の何倍も待っても割り当てられない claim は、名前の合う pool が無いなどで、この先も割り当てられない。claim を消して
    // 終える。sandbox がまだ無いので、消しても残す作業は無い。
    if (sandbox === undefined) {
      const created = Date.parse(claim.metadata.creationTimestamp ?? "");
      if (Number.isFinite(created) && Date.now() - created > UNASSIGNED_CLAIM_MS) {
        await this.#options.api.delete(CLAIM_GROUP, "sandboxclaims", claimName(key));
        return;
      }
      throw new Error(`the claim for ${key} has no sandbox yet`);
    }
    await this.#options.api.mergePatch(SANDBOX_GROUP, "sandboxes", sandbox, { spec: { operatingMode: "Suspended" } });
    // 眠らせた claim は、眠らせた時刻から数えて古くなる。眠ったまま何日も待つ session の claim も、使った時刻が新しいうちは消されない。
    await this.#touch(claimName(key));
  }

  /**
   * 使った時刻を書き直す。書けなくても sandbox は使えるので投げない。書けなければ operator は作った時刻から数えるので、最大の年齢を
   * 越えて使い続けた claim が消され、次の呼び出しが新しい sandbox を git bundle から戻す。
   */
  async #touch(claim: string): Promise<void> {
    await this.#options.api.mergePatch(CLAIM_GROUP, "sandboxclaims", claim, { metadata: { annotations: { [LAST_USED_ANNOTATION]: new Date().toISOString() } } }).catch(() => undefined);
  }

  async release(key: string): Promise<void> {
    await this.#options.api.delete(CLAIM_GROUP, "sandboxclaims", claimName(key));
  }

  async #waitForSandbox(claim: string): Promise<string> {
    return this.#poll(async () => (await this.#options.api.get(CLAIM_GROUP, "sandboxclaims", claim))?.status?.sandbox?.name);
  }

  async #waitForPod(sandbox: string): Promise<string> {
    return this.#poll(async () => {
      const object = await this.#options.api.get(SANDBOX_GROUP, "sandboxes", sandbox);
      // 起こした直後は、止める前の Ready が status に残っていることがある。condition が observedGeneration を持っていれば、
      // 起こした変更を controller が見たあとの Ready だけを信じる。古い Ready を信じると、止まりかけの Pod に exec が届く。
      const generation = object?.metadata.generation;
      const ready =
        object?.status?.conditions?.some((c) => c.type === "Ready" && c.status === "True" && (c.observedGeneration === undefined || generation === undefined || c.observedGeneration >= generation)) ?? false;
      return ready ? (object?.metadata.annotations?.[POD_NAME_ANNOTATION] ?? sandbox) : undefined;
    });
  }

  async #poll(read: () => Promise<string | undefined>): Promise<string> {
    const deadline = Date.now() + (this.#options.readyTimeoutMs ?? 120_000);
    while (Date.now() < deadline) {
      const value = await read();
      if (value !== undefined) return value;
      await new Promise((resolve) => setTimeout(resolve, this.#options.pollMs ?? 500));
    }
    throw new Error("Sandbox did not become ready in time");
  }
}
