import type { FormicaEvent } from "@formica/core";

/**
 * Sentry の webhook をそろえる。エラーメッセージとスタックトレースは利用者の入力を含みうるので、
 * 本文として残すが、エージェントには引用として渡す。fingerprint を同じ障害を結ぶ手がかりにする。
 */
export function normalizeSentry(resource: string, payload: Record<string, unknown>, now: string, delivery = ""): FormicaEvent | undefined {
  if (resource !== "issue" && resource !== "event_alert") return undefined;
  const data = payload.data as { issue?: { id: string; shortId?: string; project?: { slug?: string } }; event?: { event_id?: string; issue_id?: string } } | undefined;
  const issueId = data?.issue?.id ?? data?.event?.issue_id;
  if (issueId === undefined) return undefined;
  const action = (payload.action as string | undefined) ?? "triggered";
  return {
    // 同じ issue が直ったあとにまた起きても、配送ごとに別のイベントにする。Sentry は配送ごとに Request-ID を付ける。
    id: `sentry:${resource}:${issueId}:${action}:${data?.event?.event_id ?? ""}:${delivery}`,
    source: "sentry",
    type: `sentry.${resource}.${action}`,
    occurredAt: now,
    actor: { kind: "system", name: "sentry" },
    refs: { sentryIssue: issueId, incident: `sentry:${issueId}` },
  };
}

export function sentryBody(payload: Record<string, unknown>): string | undefined {
  const data = payload.data as { issue?: { title?: string; culprit?: string }; event?: { title?: string; message?: string } } | undefined;
  const parts = [data?.issue?.title ?? data?.event?.title, data?.issue?.culprit, data?.event?.message].filter((p) => p !== undefined);
  return parts.length === 0 ? undefined : parts.join("\n");
}
