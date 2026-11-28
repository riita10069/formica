import { createHash, timingSafeEqual } from "node:crypto";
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
let manager: SecretsManagerClient | undefined;
let loaded: Promise<Record<string, unknown>> | undefined;

// 秘密は Terraform が作る一つの入れ物に JSON で置く。
// 読めなかったときは覚えずに、次の配送で読み直す。失敗を覚えると、実行環境が回収されるまで正しい配送もすべて捨てる。
function webhookSecrets(): Promise<Record<string, unknown>> {
  manager ??= new SecretsManagerClient({});
  loaded ??= manager
    .send(new GetSecretValueCommand({ SecretId: env("FORMICA_WEBHOOK_SECRET_ID") }))
    .then((r) => JSON.parse(r.SecretString ?? "{}") as Record<string, unknown>)
    .catch((error: unknown) => {
      loaded = undefined;
      throw error;
    });
  return loaded;
}

function setup(): { connector: Connector; secrets: SecretSource } {
  if (connector !== undefined && secrets !== undefined) return { connector, secrets };
  const eventBridge = new EventBridgeClient({});
  const s3 = new S3Client({});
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
  // クラスタの中の受け口と同じ名前で引けるよう、property に読み替える。
  secrets = {
    get: async (name) => {
      const property = WEBHOOK_SECRET_PROPERTIES[name];
      if (property === undefined) throw new Error(`Unknown webhook secret ${name}`);
      const value = (await webhookSecrets())[property];
      if (typeof value !== "string" || value === "") throw new Error(`The webhook secret has no ${property}`);
      return value;
    },
  };
  // 間引きの規則はクラスタの中の connector と同じものを Terraform から受ける。
  const list = (name: string) => (process.env[name] ?? "").split(",").filter(Boolean);
  connector = new Connector({ bus, objects, rules: { selfSlack: [], dropTypes: list("FORMICA_DROP_TYPES") } });
  return { connector, secrets };
}

/** API Gateway の HTTP API の REQUEST の authorizer が渡すもの。 */
interface AuthorizerEvent {
  readonly type: "REQUEST";
  readonly routeArn: string;
  readonly queryStringParameters?: Record<string, string | undefined>;
}

const isAuthorizerEvent = (event: HttpEvent | AuthorizerEvent): event is AuthorizerEvent => "routeArn" in event && event.type === "REQUEST";

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * 公開の口の authorizer。webhook の URL の key が、秘密の入れ物の url-key と一致するときだけ Lambda の本体に通す。
 * GitHub と Sentry は SigV4 で署名できず、本文の署名は authorizer からは見えないので、URL に載せた鍵で確かめ、本文の署名は
 * 本体が今までどおり確かめる。url-key が置かれていなければ、どの要求も通さない。
 */
export async function authorize(event: AuthorizerEvent): Promise<{ isAuthorized: boolean }> {
  const given = event.queryStringParameters?.key ?? "";
  const expected = await webhookSecrets()
    .then((all) => all["url-key"])
    .catch(() => undefined);
  if (typeof expected !== "string" || expected.length < 32 || given === "") return { isAuthorized: false };
  return { isAuthorized: timingSafeEqual(digest(given), digest(expected)) };
}

export async function handler(event: AuthorizerEvent): Promise<{ isAuthorized: boolean }>;
export async function handler(event: HttpEvent): Promise<{ statusCode: number; body: string }>;
export async function handler(event: HttpEvent | AuthorizerEvent): Promise<{ statusCode: number; body: string } | { isAuthorized: boolean }> {
  // 一つの関数で authorizer と本体を兼ねる。authorizer の呼び出しには type と routeArn がある。
  if (isAuthorizerEvent(event)) return authorize(event);
  const deps = setup();
  const headers: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(event.headers)) headers[key.toLowerCase()] = value;
  const body = event.body === undefined ? "" : event.isBase64Encoded === true ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  const result = await handleWebhook({ path: event.rawPath, headers, body }, deps);
  return { statusCode: result.status, body: result.body };
}
