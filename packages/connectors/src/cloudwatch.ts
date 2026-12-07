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

/** formica が受ける AWS のセキュリティの finding。GuardDuty は重さが 7 以上、Security Hub は HIGH と CRITICAL だけを EventBridge のルールで流す。 */
const FINDING_TYPES = ["GuardDuty Finding", "Security Hub Findings - Imported"];

/**
 * GuardDuty と Security Hub の finding。aws-security のシステムとして名乗り、修正と調査の候補を作れる。finding の ID を同じ障害を
 * 結ぶ鍵にする。Security Hub は一つのイベントに複数の finding を載せられるが、最初の一つだけを受け、残りは triage が見回りで読む。
 */
export function normalizeFinding(event: Record<string, unknown>): FormicaEvent | undefined {
  const type = event["detail-type"];
  if (typeof type !== "string" || !FINDING_TYPES.includes(type)) return undefined;
  const finding = findingOf(event);
  if (finding === undefined) return undefined;
  return {
    id: `aws:${String(event.id)}`,
    source: "aws",
    type: `aws.finding.${finding.source}`,
    occurredAt: typeof event.time === "string" ? event.time : new Date().toISOString(),
    actor: { kind: "system", name: "aws-security" },
    refs: { finding: finding.id, findingSource: finding.source, incident: `finding:${finding.id}` },
  };
}

type Finding = { readonly id: string; readonly source: "guardduty" | "securityhub"; readonly title: string; readonly severity: string; readonly resource: string; readonly description: string };

function findingOf(event: Record<string, unknown>): Finding | undefined {
  const detail = (event.detail ?? {}) as Record<string, unknown>;
  if (event["detail-type"] === "GuardDuty Finding") {
    const d = detail as { id?: string; title?: string; severity?: number; description?: string; resource?: { resourceType?: string; instanceDetails?: { instanceId?: string } } };
    if (typeof d.id !== "string") return undefined;
    return { id: d.id, source: "guardduty", title: d.title ?? "", severity: String(d.severity ?? "?"), resource: [d.resource?.resourceType, d.resource?.instanceDetails?.instanceId].filter(Boolean).join(" "), description: d.description ?? "" };
  }
  const f = ((detail as { findings?: unknown[] }).findings ?? [])[0] as
    | { Id?: string; ProductName?: string; ProductArn?: string; Title?: string; Description?: string; Severity?: { Label?: string }; Resources?: { Type?: string; Id?: string }[] }
    | undefined;
  if (typeof f?.Id !== "string") return undefined;
  // GuardDuty の finding は Security Hub にも写り、別の Id で届く。GuardDuty からじかに届く方だけを受け、一つの finding を一つの障害にする。
  if (f.ProductName === "GuardDuty" || /[:/]product\/aws\/guardduty$/.test(f.ProductArn ?? "")) return undefined;
  return { id: f.Id, source: "securityhub", title: f.Title ?? "", severity: f.Severity?.Label ?? "?", resource: (f.Resources ?? []).slice(0, 3).map((r) => `${r.Type ?? "?"} ${r.Id ?? "?"}`).join(", "), description: f.Description ?? "" };
}

/** finding の本文。題、重さ、資源、説明を書く。説明は AWS が書くが、資源の名前は誰でも付けられるので triage には引用として渡る。 */
export function findingBody(event: Record<string, unknown>): string | undefined {
  const f = findingOf(event);
  if (f === undefined) return undefined;
  return [`${f.source === "guardduty" ? "GuardDuty" : "Security Hub"} finding, severity ${f.severity}: ${f.title}`, `Resource: ${f.resource || "?"}`, f.description.slice(0, 2000), "Read it in full with read_finding."].join("\n");
}
