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
  // GitHub の道具。どの役割も読め、書き込みは役割ごとに道具を持たせたうえで、信頼ポリシーの出力の決まりで確かめる。
  { name: "github_list_issues", group: "common", location: "harness", readsHoldout: false },
  { name: "github_read", group: "common", location: "harness", readsHoldout: false },
  { name: "github_comment", group: "common", location: "harness", readsHoldout: false },
  { name: "github_label", group: "common", location: "harness", readsHoldout: false },
  { name: "github_assign_self", group: "common", location: "harness", readsHoldout: false },
  { name: "github_open_issue", group: "common", location: "harness", readsHoldout: false },
  // コードを書く道具。builder と Meta の改善役が使う。
  { name: "read", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "edit", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "write", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "grep", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "find", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "bash", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "provision", group: "coding", location: "harness", readsHoldout: false },
  { name: "lsp_definition", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "lsp_references", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "lsp_diagnostics", group: "coding", location: "sandbox", readsHoldout: false },
  { name: "review", group: "coding", location: "harness", readsHoldout: false },
  // planner の道具。読むだけの coding の道具も使えるよう、軽い sandbox の read と grep を planning にも置く。
  { name: "write_plan", group: "planning", location: "harness", readsHoldout: false },
  // judge の道具。holdout を読めるのは judge だけ。
  { name: "read_scenarios", group: "judging", location: "harness", readsHoldout: true },
  { name: "run_scenarios", group: "judging", location: "sandbox", readsHoldout: true },
  { name: "record_verdict", group: "judging", location: "harness", readsHoldout: true },
  { name: "probe", group: "judging", location: "sandbox", readsHoldout: false },
  // QA の道具。holdout には足すだけで、読み返すのは自分が書いたものの一覧だけ。
  { name: "append_scenario", group: "qa", location: "harness", readsHoldout: false },
  { name: "append_steps", group: "qa", location: "harness", readsHoldout: false },
  // triage の道具。
  { name: "propose_candidate", group: "triage", location: "harness", readsHoldout: false },
  { name: "slack_reply", group: "triage", location: "harness", readsHoldout: false },
  // PM の道具。scenario は読めない。
  { name: "backlog_add", group: "pm", location: "harness", readsHoldout: false },
  { name: "backlog_update", group: "pm", location: "harness", readsHoldout: false },
  { name: "write_spec", group: "pm", location: "harness", readsHoldout: false },
  { name: "dispatch", group: "pm", location: "harness", readsHoldout: false },
  { name: "slack_post", group: "pm", location: "harness", readsHoldout: false },
  { name: "open_issue", group: "pm", location: "harness", readsHoldout: false },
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
  // Meta の改善役の道具。formica のリポジトリへの PR を publisher に頼む。
  { name: "propose_change", group: "meta", location: "harness", readsHoldout: false },
];
