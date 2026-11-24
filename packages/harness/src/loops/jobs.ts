import * as k8s from "@kubernetes/client-node";

/** Job の状態。succeeded と failed は終わったことを示す。 */
export type JobState = "running" | "succeeded" | "failed";

/** ベンチマークと再生を Kubernetes の Job で流す口。テストでは偽物を渡す。 */
export interface JobRunner {
  start(name: string, spec: JobSpec): Promise<void>;
  state(name: string): Promise<JobState>;
}

export interface JobSpec {
  readonly image: string;
  readonly args: readonly string[];
  readonly serviceAccountName: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly activeDeadlineSeconds?: number;
}

/**
 * batch/v1 の Job を作る。Job の Pod は役割と同じく Pod Identity で Bedrock を呼び、結果はオブジェクトストアに書く。
 * 終わった Job は ttlSecondsAfterFinished で消え、計算資源を残さない。
 */
export class KubeJobRunner implements JobRunner {
  readonly #api: k8s.BatchV1Api;
  readonly #namespace: string;

  constructor(namespace: string, config: k8s.KubeConfig = defaultConfig()) {
    this.#api = config.makeApiClient(k8s.BatchV1Api);
    this.#namespace = namespace;
  }

  async start(name: string, spec: JobSpec): Promise<void> {
    try {
      await this.#api.createNamespacedJob({
        namespace: this.#namespace,
        body: {
          apiVersion: "batch/v1",
          kind: "Job",
          metadata: { name, labels: { "app.kubernetes.io/managed-by": "formica" } },
          spec: {
            backoffLimit: 0,
            ttlSecondsAfterFinished: 3600,
            activeDeadlineSeconds: spec.activeDeadlineSeconds ?? 4 * 3600,
            template: {
              metadata: { labels: { "app.kubernetes.io/name": "formica-job" } },
              spec: {
                restartPolicy: "Never",
                serviceAccountName: spec.serviceAccountName,
                securityContext: { runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
                containers: [
                  {
                    name: "job",
                    image: spec.image,
                    args: [...spec.args],
                    env: Object.entries(spec.env ?? {}).map(([n, value]) => ({ name: n, value })),
                    securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
                  },
                ],
              },
            },
          },
        },
      });
    } catch (error) {
      // 同じ名前の Job は、phase をやり直したときにもう作ってある。
      if ((error as { code?: number }).code !== 409) throw error;
    }
  }

  async state(name: string): Promise<JobState> {
    const job = await this.#api.readNamespacedJob({ name, namespace: this.#namespace });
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
