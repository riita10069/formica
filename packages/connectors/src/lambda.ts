import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { Bus, FormicaEvent, ObjectStore, SecretSource } from "@formica/core";
import { Connector } from "./connector.ts";
import { handleWebhook } from "./webhook.ts";

/**
 * 公開の webhook の Lambda。Terraform の enable_public_webhooks を true にしたときだけ API Gateway の後ろに作られる。
 * クラスタの中の受け口と同じ handleWebhook で署名を確かめ、通ったものだけを EventBridge の formica バスに入れる。
 * 署名の無い要求はバスに入る前に捨てる。
 */
interface HttpEvent {
  readonly rawPath: string;
  readonly headers: Record<string, string | undefined>;
  readonly body?: string;
  readonly isBase64Encoded?: boolean;
}

/** handleWebhook が引く秘密の名前と、Secrets Manager の入れ物の property の対応。 */
const WEBHOOK_SECRET_PROPERTIES: Readonly<Record<string, string>> = { "github-webhook-secret": "github", "sentry-client-secret": "sentry" };

const env = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
};

let connector: Connector | undefined;
let secrets: SecretSource | undefined;

function setup(): { connector: Connector; secrets: SecretSource } {
  if (connector !== undefined && secrets !== undefined) return { connector, secrets };
  const eventBridge = new EventBridgeClient({});
  const s3 = new S3Client({});
  const manager = new SecretsManagerClient({});
  const bus: Bus = {
    publish: async (event: FormicaEvent) => {
      const result = await eventBridge.send(
        new PutEventsCommand({ Entries: [{ EventBusName: env("FORMICA_EVENT_BUS"), Source: "formica.webhook", DetailType: event.type, Detail: JSON.stringify(event) }] }),
      );
      // PutEvents は entry が入らなくても成功で返る。入らなかったら投げて 5xx にし、送り手に失敗を知らせる。
      if ((result.FailedEntryCount ?? 0) > 0) throw new Error(`EventBridge refused the event: ${result.Entries?.[0]?.ErrorCode ?? "unknown"}`);
    },
    receive: () => Promise.reject(new Error("the webhook only publishes")),
    replay: () => {
      throw new Error("the webhook only publishes");
    },
    close: () => Promise.resolve(),
  };
  const objects: ObjectStore = {
    put: async (key, body) => {
      await s3.send(new PutObjectCommand({ Bucket: env("FORMICA_OBJECTS_BUCKET"), Key: key, Body: body }));
    },
    get: () => Promise.reject(new Error("the webhook only writes event bodies")),
    putIfAbsent: () => Promise.reject(new Error("the webhook only writes event bodies")),
    list: () => Promise.reject(new Error("the webhook only writes event bodies")),
  };
  // 秘密は Terraform が作る一つの入れ物に JSON で置く。クラスタの中の受け口と同じ名前で引けるよう、property に読み替える。
  let loaded: Promise<Record<string, unknown>> | undefined;
  secrets = {
    get: async (name) => {
      const property = WEBHOOK_SECRET_PROPERTIES[name];
      if (property === undefined) throw new Error(`Unknown webhook secret ${name}`);
      // 読めなかったときは覚えずに、次の配送で読み直す。失敗を覚えると、実行環境が回収されるまで正しい配送もすべて捨てる。
      loaded ??= manager
        .send(new GetSecretValueCommand({ SecretId: env("FORMICA_WEBHOOK_SECRET_ID") }))
        .then((r) => JSON.parse(r.SecretString ?? "{}") as Record<string, unknown>)
        .catch((error: unknown) => {
          loaded = undefined;
          throw error;
        });
      const value = (await loaded)[property];
      if (typeof value !== "string" || value === "") throw new Error(`The webhook secret has no ${property}`);
      return value;
    },
  };
  // 間引きの規則はクラスタの中の connector と同じものを Terraform から受ける。
  const list = (name: string) => (process.env[name] ?? "").split(",").filter(Boolean);
  connector = new Connector({ bus, objects, rules: { selfGitHub: list("FORMICA_SELF_GITHUB"), selfSlack: [], dropTypes: list("FORMICA_DROP_TYPES") } });
  return { connector, secrets };
}

export async function handler(event: HttpEvent): Promise<{ statusCode: number; body: string }> {
  const deps = setup();
  const headers: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(event.headers)) headers[key.toLowerCase()] = value;
  const body = event.body === undefined ? "" : event.isBase64Encoded === true ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  const result = await handleWebhook({ path: event.rawPath, headers, body }, deps);
  return { statusCode: result.status, body: result.body };
}
