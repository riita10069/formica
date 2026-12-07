import { CloudWatchClient, DescribeAlarmHistoryCommand, DescribeAlarmsCommand, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient, GetQueryResultsCommand, StartQueryCommand, StopQueryCommand } from "@aws-sdk/client-cloudwatch-logs";
import { GetFindingsCommand as GetGuardDutyFindingsCommand, GuardDutyClient, ListDetectorsCommand } from "@aws-sdk/client-guardduty";
import { GetFindingsCommand as GetSecurityHubFindingsCommand, SecurityHubClient } from "@aws-sdk/client-securityhub";
import { quote, redactSecrets } from "@formica/policy";

/**
 * triage が本番の障害と AWS のセキュリティの finding を調べる、読むだけの道具の中身。docs/incidents.md の「調べる」。返す文章には
 * 利用者の入力や資源の名前が混じるので、個人情報と秘密に見える値を伏せてから引用として渡す。IAM の role も読むだけに絞る。
 */

/** AWS を読む口。テストでは偽物に替える。 */
export interface Observe {
  readonly alarm: (name: string) => Promise<string>;
  readonly logs: (group: string, query: string, minutes: number) => Promise<string>;
  readonly finding: (source: string, id: string) => Promise<string>;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
// IPv6 は :: で 0 の並びを縮めた形 (2001:db8::1、::1) も伏せる。候補を広く取り、縮めた印が一つまでで、縮めていなければ八つの
// 組で、数字を含むものだけを伏せる。時刻の 10:30:00 や C++ の std::vector は残す。
const IPV6 = /(?<![0-9A-Za-z:.])(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(?![0-9A-Za-z:])/g;
const ipv6Like = (candidate: string): boolean => {
  const compressed = candidate.split("::").length - 1;
  if (compressed > 1 || !/[0-9]/.test(candidate)) return false;
  const groups = candidate.split(":");
  return compressed === 1 || (groups.length === 8 && groups.every((group) => group !== ""));
};
const PHONE = /(?<![\w-])\+?\d[\d -]{8,}\d(?![\w-])/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
// 名前の付いた秘密の値。redactSecrets は値が乱数らしいときだけ消すが、本番のログの session の ID や短い token も、利用者に
// なりすます手がかりになるので、名前で伏せる。token=、api_key=、"session": "..." のような形。
const KEYED = /(?<![A-Za-z0-9])([A-Za-z0-9_-]{0,32}(?:token|api[_-]?key|apikey|session(?:[_-]?id)?|sessid|sid|secret|password|passwd)"?\s*[=:]\s*"?)[^\s"'&;,}]+/gi;
// Cookie と Set-Cookie の頭は、行の終わりまでを伏せる。どの名前の cookie が session かは製品ごとに違う。
const COOKIE = /\b((?:set-)?cookie"?\s*[=:]\s*)[^\n]*/gi;

/** 個人情報と秘密に見える値を伏せる。メールアドレス、IP アドレス、電話番号、Authorization と Cookie の値、名前の付いた秘密、秘密の形の文字列。 */
export function mask(text: string): string {
  const masked = text
    .replace(EMAIL, "[email]")
    .replace(BEARER, "$1 [redacted]")
    .replace(COOKIE, "$1[redacted]")
    .replace(KEYED, "$1[redacted]")
    // IPv4 を先に伏せ、::ffff:203.0.113.7 のように IPv6 に埋めた IPv4 も残さない。
    .replace(IPV4, "[ip]")
    .replace(IPV6, (candidate) => (ipv6Like(candidate) ? "[ip]" : candidate))
    .replace(PHONE, "[phone]");
  return redactSecrets(masked).text;
}

/** Logs Insights の query に、log group を変える句や、ほかのアカウントを読む句が無いか。あれば理由。 */
export function queryRefusal(query: string): string | undefined {
  if (query.length > 2000) return "The query is longer than 2000 characters.";
  if (/\bSOURCE\b/i.test(query)) return "The query may not name its own log groups with SOURCE; pass logGroup instead.";
  return undefined;
}

/** 実際の AWS を読む口。region は formica が動く region。 */
export function awsObserve(region: string): Observe {
  const cloudwatch = new CloudWatchClient({ region });
  const logs = new CloudWatchLogsClient({ region });
  const guardduty = new GuardDutyClient({ region });
  const securityhub = new SecurityHubClient({ region });
  return {
    alarm: async (name) => {
      const alarm = (await cloudwatch.send(new DescribeAlarmsCommand({ AlarmNames: [name] }))).MetricAlarms?.[0];
      if (alarm === undefined) return `No metric alarm named ${name}.`;
      const history = (await cloudwatch.send(new DescribeAlarmHistoryCommand({ AlarmName: name, HistoryItemType: "StateUpdate", MaxRecords: 10 }))).AlarmHistoryItems ?? [];
      const lines = [
        `Alarm ${name}: ${alarm.StateValue ?? "?"} since ${alarm.StateUpdatedTimestamp?.toISOString() ?? "?"}.`,
        `Metric ${alarm.Namespace ?? "?"} ${alarm.MetricName ?? "?"} (${(alarm.Dimensions ?? []).map((d) => `${d.Name}=${d.Value}`).join(", ")}), ${alarm.Statistic ?? alarm.ExtendedStatistic ?? "?"} over ${alarm.Period ?? "?"}s, ${alarm.ComparisonOperator ?? "?"} ${alarm.Threshold ?? "?"}.`,
        "State changes, newest first:",
        ...history.map((h) => `- ${h.Timestamp?.toISOString() ?? "?"}: ${h.HistorySummary ?? ""}`),
      ];
      if (alarm.MetricName !== undefined && alarm.Namespace !== undefined && alarm.Period !== undefined) {
        const end = new Date();
        const data = await cloudwatch.send(
          new GetMetricDataCommand({
            StartTime: new Date(end.getTime() - 3 * 3_600_000),
            EndTime: end,
            MetricDataQueries: [{ Id: "m", MetricStat: { Metric: { Namespace: alarm.Namespace, MetricName: alarm.MetricName, Dimensions: alarm.Dimensions }, Period: alarm.Period, Stat: alarm.Statistic ?? "Average" } }],
          }),
        );
        const series = data.MetricDataResults?.[0];
        const points = (series?.Timestamps ?? []).map((t, i) => `${t.toISOString().slice(11, 16)} ${series?.Values?.[i] ?? "?"}`).slice(0, 36);
        lines.push(`The metric over the last 3 hours, newest first: ${points.join(", ") || "no data"}.`);
      }
      return quote(mask(lines.join("\n")));
    },
    logs: async (group, query, minutes) => {
      const end = Math.floor(Date.now() / 1000);
      const started = await logs.send(new StartQueryCommand({ logGroupName: group, queryString: query, startTime: end - minutes * 60, endTime: end, limit: 50 }));
      const queryId = started.queryId;
      if (queryId === undefined) return "Logs Insights did not start the query.";
      for (let i = 0; i < 30; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const result = await logs.send(new GetQueryResultsCommand({ queryId }));
        if (result.status === "Running" || result.status === "Scheduled") continue;
        if (result.status !== "Complete") return `The query ended ${result.status ?? "?"}.`;
        const rows = (result.results ?? []).map((row) => row.filter((f) => f.field !== "@ptr").map((f) => `${f.field}=${(f.value ?? "").slice(0, 500)}`).join(" "));
        return [`${rows.length} row(s) from ${group} over the last ${minutes} minutes:`, quote(mask(rows.join("\n").slice(0, 12_000)))].join("\n");
      }
      await logs.send(new StopQueryCommand({ queryId })).catch(() => undefined);
      return "The query did not finish in 30 seconds; narrow it.";
    },
    finding: async (source, id) => {
      if (source === "guardduty") {
        const detector = (await guardduty.send(new ListDetectorsCommand({}))).DetectorIds?.[0];
        if (detector === undefined) return "GuardDuty has no detector in this region.";
        const f = (await guardduty.send(new GetGuardDutyFindingsCommand({ DetectorId: detector, FindingIds: [id] }))).Findings?.[0];
        if (f === undefined) return `No GuardDuty finding ${id}.`;
        return quote(mask([`GuardDuty ${f.Type ?? "?"}, severity ${f.Severity ?? "?"}, seen ${f.Service?.Count ?? "?"} time(s), last ${f.UpdatedAt ?? "?"}: ${f.Title ?? ""}`, f.Description ?? "", `Resource: ${JSON.stringify(f.Resource ?? {}).slice(0, 3000)}`, `Action: ${JSON.stringify(f.Service?.Action ?? {}).slice(0, 3000)}`].join("\n")));
      }
      if (source === "securityhub") {
        const f = (await securityhub.send(new GetSecurityHubFindingsCommand({ Filters: { Id: [{ Value: id, Comparison: "EQUALS" }] }, MaxResults: 1 }))).Findings?.[0];
        if (f === undefined) return `No Security Hub finding ${id}.`;
        return quote(
          mask(
            [
              `Security Hub finding from ${f.ProductName ?? "?"}, severity ${f.Severity?.Label ?? "?"}, workflow ${f.Workflow?.Status ?? "?"}, record ${f.RecordState ?? "?"}: ${f.Title ?? ""}`,
              f.Description ?? "",
              `Resources: ${(f.Resources ?? []).map((r) => `${r.Type ?? "?"} ${r.Id ?? "?"}`).join(", ")}`,
              `Remediation: ${f.Remediation?.Recommendation?.Text ?? ""} ${f.Remediation?.Recommendation?.Url ?? ""}`,
              ...(f.Vulnerabilities ?? []).slice(0, 5).map((v) => `Vulnerability ${v.Id ?? "?"}: ${(v.VulnerablePackages ?? []).map((p) => `${p.Name ?? "?"} ${p.Version ?? "?"} fixed in ${p.FixedInVersion ?? "?"}`).join(", ")}`),
            ].join("\n"),
          ),
        );
      }
      return `${source} is not guardduty or securityhub.`;
    },
  };
}
