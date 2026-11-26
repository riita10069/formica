import * as k8s from "@kubernetes/client-node";

/** Job の状態。succeeded と failed は終わったことを示す。gone は、終わった Job が ttlSecondsAfterFinished で消えたあと。 */
export type JobState = "running" | "succeeded" | "failed" | "gone";

/** ベンチマークと再生を Kubernetes の Job で流す口。テストでは偽物を渡す。 */
export interface JobRunner {
  start(name: string, spec: JobSpec): Promise<void>;
  state(name: string): Promise<JobState>;
  /** まだ終わっていない評価の Job。candidate は Meta の候補の formica を流す Job かどうか。 */
  active(): Promise<readonly { readonly name: string; readonly candidate: boolean }[]>;
  /** Job を Pod ごと消す。無ければ何もしない。 */
  stop?(name: string): Promise<void>;
}

/**
 * Job の中身。呼び手が決めるのはイメージと引数と ServiceAccount だけで、環境変数と volume は KubeJobRunner が決まった形で付ける。
 * admission の policy も、この形から外れた Job を拒む。
 */
export interface JobSpec {
  readonly image: string;
  readonly args: readonly string[];
  readonly serviceAccountName: string;
  readonly activeDeadlineSeconds?: number;
}

/** 評価の Job の Pod の終わりの猶予。admission の policy もこの値に固定する。 */
export const EVALUATION_GRACE_SECONDS = 120;

/** 評価の Job の設定の ConfigMap と、データベースの接続の Secret。評価の namespace に置く。 */
export const EVALUATION_CONFIG_MAP = "formica-evaluation";
export const EVALUATION_DATABASE_SECRET = "formica-database";
/** Meta の候補を流す Job の接続。採点する Job が許したその一回の schema にしか触れない利用者。 */
export const CANDIDATE_DATABASE_SECRET = "formica-database-candidate";

/**
 * batch/v1 の Job を作る。Job の Pod は役割と同じく Pod Identity で Bedrock を呼び、結果はオブジェクトストアに書く。
 * 設定は ConfigMap から、データベースの接続は Secret のファイルから読む。根のファイルシステムは読み取りだけにし、
 * 書けるのは /tmp の emptyDir だけにする。終わった Job は ttlSecondsAfterFinished で消え、計算資源を残さない。
 */
export function jobManifest(name: string, spec: JobSpec): k8s.V1Job {
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: { name, labels: { "app.kubernetes.io/managed-by": "formica", "formica.dev/candidate": spec.args[0] === "candidate" ? "true" : "false" } },
    spec: {
      backoffLimit: 0,
      ttlSecondsAfterFinished: 3600,
      activeDeadlineSeconds: spec.activeDeadlineSeconds ?? 4 * 3600,
      template: {
        // 採点する Pod だけが mock の GitHub に status を書きに出られる。NetworkPolicy はこのラベルで分け、admission policy は
        // 採点する利用者の Job だけにこのラベルを許す。流す Job が名乗っても作れない。
        metadata: { labels: { "app.kubernetes.io/name": "formica-job", "formica.dev/part": spec.args[0] === "score" ? "scorer" : "runner" } },
        spec: {
          restartPolicy: "Never",
          // 評価をやめて Job を消したとき、採点する Job が止める印を置き、見張りを待って sandbox を消すまでの猶予。既定の三十秒では
          // 後片付けの前に SIGKILL される。
          terminationGracePeriodSeconds: EVALUATION_GRACE_SECONDS,
          serviceAccountName: spec.serviceAccountName,
          automountServiceAccountToken: true,
          securityContext: { runAsNonRoot: true, runAsUser: 10001, seccompProfile: { type: "RuntimeDefault" } },
          containers: [
            {
              name: "job",
              image: spec.image,
              args: [...spec.args],
              envFrom: [{ configMapRef: { name: EVALUATION_CONFIG_MAP } }],
              volumeMounts: [
                { name: "config", mountPath: "/etc/formica", readOnly: true },
                { name: "secrets", mountPath: "/var/run/formica/secrets", readOnly: true },
                { name: "tmp", mountPath: "/tmp" },
              ],
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
            },
          ],
          volumes: [
            { name: "config", configMap: { name: EVALUATION_CONFIG_MAP, items: [{ key: "agent.json", path: "agent.json" }] } },
            // 流す Job は、今の版でも候補でも、採点する Job の judge と QA の記録を読めない利用者でつなぐ。流す Job では builder の
            // コードが動き、そのコードは Meta が自動で merge できる。
            { name: "secrets", secret: { secretName: spec.args[0] === "score" ? EVALUATION_DATABASE_SECRET : CANDIDATE_DATABASE_SECRET, defaultMode: 0o400 } },
            { name: "tmp", emptyDir: {} },
          ],
        },
      },
    },
  };
}

export class KubeJobRunner implements JobRunner {
  readonly #api: k8s.BatchV1Api;
  readonly #namespace: string;

  constructor(namespace: string, config: k8s.KubeConfig = defaultConfig()) {
    this.#api = config.makeApiClient(k8s.BatchV1Api);
    this.#namespace = namespace;
  }

  async start(name: string, spec: JobSpec): Promise<void> {
    try {
      await this.#api.createNamespacedJob({ namespace: this.#namespace, body: jobManifest(name, spec) });
    } catch (error) {
      // 同じ名前の Job は、phase をやり直したときにもう作ってある。
      if ((error as { code?: number }).code !== 409) throw error;
    }
  }

  async stop(name: string): Promise<void> {
    try {
      await this.#api.deleteNamespacedJob({ name, namespace: this.#namespace, propagationPolicy: "Background" });
    } catch (error) {
      if ((error as { code?: number }).code !== 404) throw error;
    }
  }

  async active(): Promise<readonly { name: string; candidate: boolean }[]> {
    const list = await this.#api.listNamespacedJob({ namespace: this.#namespace, labelSelector: "app.kubernetes.io/managed-by=formica" });
    return list.items
      .filter((job) => (job.status?.succeeded ?? 0) === 0 && (job.status?.failed ?? 0) === 0)
      .map((job) => ({ name: job.metadata?.name ?? "", candidate: job.metadata?.labels?.["formica.dev/candidate"] === "true" }));
  }

  async state(name: string): Promise<JobState> {
    let job: k8s.V1Job;
    try {
      job = await this.#api.readNamespacedJob({ name, namespace: this.#namespace });
    } catch (error) {
      // 終わった Job は一時間で消える。消えたあとは、結果の置き場を見て判断してもらう。
      if ((error as { code?: number }).code === 404) return "gone";
      throw error;
    }
    if ((job.status?.succeeded ?? 0) > 0) return "succeeded";
    if ((job.status?.failed ?? 0) > 0) return "failed";
    return "running";
  }
}

function defaultConfig(): k8s.KubeConfig {
  const config = new k8s.KubeConfig();
  config.loadFromDefault();
  return config;
}
