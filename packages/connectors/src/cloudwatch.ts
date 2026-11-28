import type { FormicaEvent } from "@formica/core";

/**
 * CloudWatch の alarm の状態変化。CloudWatch は本物を使い、EventBridge の既定のバスから formica のバスへ
 * ルールで流す。alarm の名前を同じ障害を結ぶ手がかりにする。
 */
export function normalizeCloudWatch(event: Record<string, unknown>): FormicaEvent | undefined {
  if (event["detail-type"] !== "CloudWatch Alarm State Change") return undefined;
  const detail = event.detail as { alarmName?: string; state?: { value?: string; reason?: string } } | undefined;
  const alarm = detail?.alarmName;
  if (alarm === undefined) return undefined;
  return {
    id: `cloudwatch:${String(event.id)}`,
    source: "cloudwatch",
    type: `cloudwatch.alarm.${(detail?.state?.value ?? "UNKNOWN").toLowerCase()}`,
    occurredAt: typeof event.time === "string" ? event.time : new Date().toISOString(),
    actor: { kind: "system", name: "cloudwatch" },
    refs: { alarm, incident: `alarm:${alarm}` },
  };
}

export const cloudWatchBody = (event: Record<string, unknown>): string | undefined =>
  (event.detail as { state?: { reason?: string } } | undefined)?.state?.reason;
