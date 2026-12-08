import type { ToolDescriptor } from "@formica/policy";

/**
 * formica のツールの一覧。Cedar のポリシーはここに載ったツールしか許さないので、新しいツールを足したら
 * ここにも足す。group は役割ごとのツールの束で、readsHoldout は holdout の scenario を読むかどうか。
 */
export const TOOL_CATALOG: readonly ToolDescriptor[] = [
  // どの役割も使う、context と memory の道具。
  { name: "compress", group: "common", location: "harness", readsHoldout: false },
  { name: "decompress", group: "common", location: "harness", readsHoldout: false },
  { name: "search_context", group: "common", location: "harness", readsHoldout: false },
  { name: "acp_status", group: "common", location: "harness", readsHoldout: false },
  { name: "recall", group: "common", location: "harness", readsHoldout: false },
  { name: "retain", group: "common", location: "harness", readsHoldout: false },
  { name: "subagent", group: "common", location: "harness", readsHoldout: false },
  { name: "walk_charters", group: "common", location: "harness", readsHoldout: false },
  // GitHub の道具。どの役割も読め、書き込みは役割ごとに道具を持たせたうえで、信頼ポリシーの出力の決まりで確かめる。
  { name: "github_list_issues", group: "common", location: "harness", readsHoldout: false },
  { name: "github_read", group: "common", location: "harness", readsHoldout: false },
  { name: "github_comment", group: "common", location: "harness", readsHoldout: false },
  { name: "github_label", group: "common", location: "harness", readsHoldout: false },
  { name: "github_assign_self", group: "common", location: "harness", readsHoldout: false },
  { name: "github_open_issue", group: "common", location: "harness", readsHoldout: false },
  // secretary の道具。OptChat の記憶を辿る zoom、date、search と、予定と、formica への頼み。
  { name: "zoom", group: "secretary", location: "harness", readsHoldout: false },
  { name: "date", group: "secretary", location: "harness", readsHoldout: false },
  { name: "search", group: "secretary", location: "harness", readsHoldout: false },
  { name: "schedule", group: "secretary", location: "harness", readsHoldout: false },
  { name: "list_schedules", group: "secretary", location: "harness", readsHoldout: false },
  { name: "cancel_schedule", group: "secretary", location: "harness", readsHoldout: false },
  { name: "ask_formica", group: "secretary", location: "harness", readsHoldout: false },
  // web の道具。検索は AgentCore Web Search、ページは固定層が許したサイトだけを AgentCore Browser で読む。
  { name: "web_search", group: "web", location: "harness", readsHoldout: false },
  { name: "web_fetch", group: "web", location: "harness", readsHoldout: false },
  // コードを書く道具。builder と Meta の改善役が使う。
  { name: "read", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "edit", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "write", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "grep", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "find", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "bash", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "todo", group: "coding", location: "harness", readsHoldout: false },
  { name: "verify", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "provision", group: "coding", location: "harness", readsHoldout: false },
  { name: "lsp_definition", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "lsp_references", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "lsp_diagnostics", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "review", group: "coding", location: "harness", readsHoldout: false },
  // builder の役割の会話の道具。Issue を取り、PR を直し、手を引く。コードを書く道具は作業の session にだけある。
  { name: "start_issue", group: "building", location: "harness", readsHoldout: false },
  { name: "revise_pull_request", group: "building", location: "harness", readsHoldout: false },
  { name: "release_issue", group: "building", location: "harness", readsHoldout: false },
  // planner の道具。読むだけの coding の道具も使えるよう、軽い sandbox の read と grep を planning にも置く。
  { name: "write_plan", group: "planning", location: "harness", readsHoldout: false },
  { name: "make_plan", group: "planning", location: "harness", readsHoldout: false },
  // 起動した製品をブラウザで歩き回って確かめる道具。builder と judge が自分の sandbox で使う。
  { name: "browser", group: "verifying", location: "sandbox", readsHoldout: false },
  { name: "record_exploration", group: "verifying", location: "harness", readsHoldout: false },
  // judge の道具。holdout を読めるのは judge だけ。
  { name: "read_scenarios", group: "judging", location: "harness", readsHoldout: true },
  { name: "run_scenarios", group: "judging", location: "sandbox", readsHoldout: true },
  { name: "record_verdict", group: "judging", location: "harness", readsHoldout: true },
  { name: "report_wrong_step", group: "judging", location: "harness", readsHoldout: true },
  { name: "read_ci", group: "judging", location: "harness", readsHoldout: false },
  { name: "probe", group: "judging", location: "sandbox", readsHoldout: false },
  // judge の最終確認の道具。壊れていないかを自分の sandbox で流して確かめ、tenets を守っているかを記録する。
  { name: "run_final_checks", group: "judging", location: "sandbox", readsHoldout: false },
  { name: "record_review", group: "judging", location: "harness", readsHoldout: true },
  // judge の役割の会話の道具。scenario は作業の session が読み、役割の会話は読まない。
  { name: "review_pull_request", group: "judging", location: "harness", readsHoldout: false },
  { name: "try_fixed_layer", group: "judging", location: "harness", readsHoldout: false },
  // QA の道具。holdout には足すだけで、読み返すのは自分が書いたものの一覧だけ。
  { name: "append_scenario", group: "qa", location: "harness", readsHoldout: false },
  { name: "append_steps", group: "qa", location: "harness", readsHoldout: false },
  { name: "report_missing_probe", group: "qa", location: "harness", readsHoldout: false },
  // QA が自分で残した、probe の足りない振る舞いのメモだけを読む。scenario は読まないので、holdout を読む道具には数えない。
  { name: "read_missing_probes", group: "qa", location: "harness", readsHoldout: false },
  { name: "revisit_missing_probes", group: "qa", location: "harness", readsHoldout: false },
  { name: "write_scenarios", group: "qa", location: "harness", readsHoldout: false },
  { name: "write_regression", group: "qa", location: "harness", readsHoldout: false },
  // triage の道具。
  { name: "mark_triaged", group: "triage", location: "harness", readsHoldout: false },
  { name: "read_notification", group: "triage", location: "harness", readsHoldout: false },
  { name: "open_incident_issue", group: "triage", location: "harness", readsHoldout: false },
  { name: "read_failed_ci", group: "triage", location: "harness", readsHoldout: false },
  { name: "read_alert", group: "triage", location: "harness", readsHoldout: false },
  { name: "read_dependabot_pr", group: "triage", location: "harness", readsHoldout: false },
  { name: "recent_changes", group: "triage", location: "harness", readsHoldout: false },
  { name: "find_signals", group: "triage", location: "harness", readsHoldout: false },
  { name: "read_alarm", group: "triage", location: "harness", readsHoldout: false },
  { name: "search_logs", group: "triage", location: "harness", readsHoldout: false },
  { name: "read_finding", group: "triage", location: "harness", readsHoldout: false },
  { name: "report_formica_bug", group: "triage", location: "harness", readsHoldout: false },
  { name: "open_issue_from_thread", group: "triage", location: "harness", readsHoldout: false },
  { name: "report_to_thread", group: "triage", location: "harness", readsHoldout: false },
  { name: "open_issue_from_secretary", group: "triage", location: "harness", readsHoldout: false },
  { name: "slack_reply", group: "triage", location: "harness", readsHoldout: false },
  // PM の道具。scenario は読めない。
  { name: "write_spec", group: "pm", location: "harness", readsHoldout: false },
  { name: "mark_ready", group: "pm", location: "harness", readsHoldout: false },
  { name: "unmark_ready", group: "pm", location: "harness", readsHoldout: false },
  { name: "request_pr_changes", group: "pm", location: "harness", readsHoldout: false },
  { name: "wait_for_harness", group: "pm", location: "harness", readsHoldout: false },
  { name: "wait_for_human", group: "pm", location: "harness", readsHoldout: false },
  { name: "stop_waiting", group: "pm", location: "harness", readsHoldout: false },
  { name: "resume_issue", group: "pm", location: "harness", readsHoldout: false },
  { name: "retry_gave_up", group: "pm", location: "harness", readsHoldout: false },
  { name: "check_progress", group: "pm", location: "harness", readsHoldout: false },
  { name: "slack_post", group: "pm", location: "harness", readsHoldout: false },
  { name: "recent_signals", group: "pm", location: "harness", readsHoldout: false },
  // Outer の改善役の道具。書けるのは planner と builder の設定の新しい版だけ。
  { name: "list_reactions", group: "outer", location: "harness", readsHoldout: false },
  { name: "record_hypothesis", group: "outer", location: "harness", readsHoldout: false },
  { name: "propose_config", group: "outer", location: "harness", readsHoldout: false },
  // 改善のループが読む道具。Outer の改善役と Meta の改善役が使い、どちらも書き込まない。
  { name: "list_inner_results", group: "improvement", location: "harness", readsHoldout: false },
  { name: "read_inner_session", group: "improvement", location: "harness", readsHoldout: false },
  { name: "list_config_history", group: "improvement", location: "harness", readsHoldout: false },
  { name: "list_recent_reactions", group: "improvement", location: "harness", readsHoldout: false },
  // Meta の改善役の道具。formica のリポジトリへの変更を記録し、週の task が Meta の App で PR を出す。
  { name: "propose_change", group: "meta", location: "harness", readsHoldout: false },
];
