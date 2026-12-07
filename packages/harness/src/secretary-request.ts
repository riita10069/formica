import { randomUUID } from "node:crypto";
import type { EventStore, FormicaEvent, ObjectStore, SessionDirectory } from "@formica/core";
import { viewForAgent, type TrustPolicy } from "@formica/policy";
import { colleagueSession } from "./colleague.ts";

/**
 * secretary から formica への頼み。secretary の入口が、話す人の yes を受けて送る。triage も読むので、secretary の役割のコードと
 * OptChat を読み込まない小さな部品にしておく。docs/secretary.md。
 */

/** 一人が 24 時間に formica に送れる頼みの数の既定。固定層の secretary.maxRequestsPerDay で替える。 */
export const DEFAULT_MAX_REQUESTS_PER_DAY = 10;

export interface RequestDeps {
  readonly objects: Pick<ObjectStore, "put">;
  readonly events: Pick<EventStore, "put">;
  readonly policy: () => TrustPolicy;
  readonly directory: Pick<SessionDirectory, "send">;
}

/**
 * 話す人が確かめた頼みを、その人の名の secretary.request のイベントにして triage に送る。本文は objects に置き、triage は信頼
 * ポリシーでその人を確かめてから Issue にする。ID は乱数で、ほかの人や前の頼みの ID を当てられない。
 */
export async function sendSecretaryRequest(
  deps: RequestDeps,
  request: { readonly login: string; readonly repo: string; readonly text: string; readonly id?: string; readonly at?: number },
): Promise<{ readonly event: FormicaEvent; readonly exposure: string }> {
  const id = request.id ?? secretaryRequestId(request.login);
  const event: FormicaEvent = {
    id,
    source: "secretary",
    type: "secretary.request",
    occurredAt: new Date(request.at ?? Date.now()).toISOString(),
    actor: { kind: "person", github: request.login },
    bodyRef: secretaryBodyRef(id),
    refs: { repo: request.repo },
  };
  await deps.objects.put(event.bodyRef!, request.text);
  await deps.events.put(event);
  const view = viewForAgent(deps.policy(), event, request.text);
  await deps.directory.send(`event:${event.id}`, colleagueSession("triage"), {
    kind: "submit",
    requestId: event.id,
    content: view.text,
    entry: { kind: "formica.event", data: { id: event.id, source: event.source, type: event.type, exposure: view.exposure, refs: { repo: request.repo } } },
  });
  return { event, exposure: view.exposure };
}

export const secretaryRequestId = (login: string): string => `secretary:${login}:${randomUUID()}`;
/** 頼みの本文の置き場。secretary の Pod の IAM の role は events/secretary%3A* にだけ書ける。 */
export const secretaryBodyRef = (eventId: string): string => `events/${encodeURIComponent(eventId)}`;
/** 入口が送った頼みのイベントの ID の形。triage はこの形でない secretary のイベントを Issue にしない。 */
export const SECRETARY_REQUEST_ID = /^secretary:[A-Za-z0-9-]+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
