import { describe, expect, it } from "vitest";
import { normalizeGitHub, securityAlertBody } from "../src/index.ts";

const repository = { full_name: "acme/shop", default_branch: "main", private: true };

describe("GitHub の security の alert", () => {
  it("開いた alert とまた出た alert を、同じ alert なら同じ障害の鍵のイベントにし、閉じた alert は受けない", () => {
    const opened = normalizeGitHub("dependabot_alert", "d1", { action: "created", alert: { number: 3 }, repository }, "2026-11-26T00:00:00Z");
    expect(opened).toMatchObject({ type: "github.security_alert.dependabot", actor: { kind: "system", name: "github-security" }, refs: { repo: "acme/shop", alert: "dependabot#3", incident: "github-dependabot:acme/shop#3" } });
    const again = normalizeGitHub("dependabot_alert", "d2", { action: "reintroduced", alert: { number: 3 }, repository }, "2026-11-26T00:00:00Z");
    expect(again?.refs.incident).toBe(opened?.refs.incident);
    expect(normalizeGitHub("code_scanning_alert", "c1", { action: "appeared_in_branch", ref: "refs/heads/main", alert: { number: 12 }, repository }, "")?.refs.incident).toBe("github-code_scanning:acme/shop#12");
    expect(normalizeGitHub("secret_scanning_alert", "s1", { action: "created", alert: { number: 1 }, repository }, "")?.type).toBe("github.security_alert.secret_scanning");
    expect(normalizeGitHub("code_scanning_alert", "c2", { action: "reopened_by_user", ref: "", alert: { number: 12, most_recent_instance: { ref: "refs/heads/main" } }, repository }, "")?.type).toBe("github.security_alert.code_scanning");
    expect(normalizeGitHub("dependabot_alert", "d3", { action: "auto_reopened", alert: { number: 3 }, repository }, "")?.type).toBe("github.security_alert.dependabot");
    for (const action of ["dismissed", "fixed", "resolved", "auto_dismissed"]) expect(normalizeGitHub("dependabot_alert", "x", { action, alert: { number: 3 }, repository }, "")).toBeUndefined();
  });

  it("許可の外の人が書けるものから出た alert は受けない", () => {
    // fork の PR を開けば、誰でも code scanning の alert を出せる。既定のブランチの alert だけを受ける。
    expect(normalizeGitHub("code_scanning_alert", "c3", { action: "created", ref: "refs/pull/7/merge", alert: { number: 13 }, repository }, "")).toBeUndefined();
    expect(normalizeGitHub("code_scanning_alert", "c4", { action: "created", alert: { number: 13 }, repository: { full_name: "acme/shop" } }, "")).toBeUndefined();
    // 公開のリポジトリでは、Issue や PR のコメントに誰でも秘密の形の文字列を書ける。最初に commit で見つかった秘密だけを受ける。
    const open = { full_name: "acme/site", default_branch: "main", private: false };
    expect(normalizeGitHub("secret_scanning_alert", "s2", { action: "created", alert: { number: 2, first_location_detected: { issue_comment_url: "https://api.github.com/x" } }, repository: open }, "")).toBeUndefined();
    expect(normalizeGitHub("secret_scanning_alert", "s3", { action: "created", alert: { number: 3 }, repository: open }, "")).toBeUndefined();
    expect(normalizeGitHub("secret_scanning_alert", "s4", { action: "created", alert: { number: 4, first_location_detected: { commit_sha: "abc", path: ".env" } }, repository: open }, "")?.refs.alert).toBe("secret_scanning#4");
  });

  it("本文には severity と package か rule と alert の場所を書き、漏れた秘密の値は書かない", () => {
    const dependabot = securityAlertBody("dependabot_alert", {
      alert: {
        html_url: "https://github.com/acme/shop/security/dependabot/3",
        dependency: { package: { name: "lodash", ecosystem: "npm" }, manifest_path: "package.json" },
        security_advisory: { ghsa_id: "GHSA-xxxx", summary: "Prototype pollution", severity: "high" },
        security_vulnerability: { first_patched_version: { identifier: "4.17.21" } },
      },
    });
    expect(dependabot).toContain("high severity in npm package lodash (package.json)");
    expect(dependabot).toContain("First patched version: 4.17.21.");
    const scan = securityAlertBody("code_scanning_alert", { alert: { rule: { id: "js/sql-injection", security_severity_level: "critical", description: "SQL built from user input" }, most_recent_instance: { location: { path: "src/db.ts", start_line: 42 } } } });
    expect(scan).toContain("critical js/sql-injection at src/db.ts:42");
    const secret = securityAlertBody("secret_scanning_alert", { alert: { secret_type_display_name: "AWS Access Key", secret: "AKIAEXAMPLE" } });
    expect(secret).toContain("AWS Access Key");
    expect(secret).not.toContain("AKIAEXAMPLE");
  });
});
