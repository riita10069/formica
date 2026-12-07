// formica の信頼ポリシーの例。Cedar は permit が一つも当たらなければ拒否するので、既定では誰も信頼しない。

// allowlist の人は、機能、修正、調査を含むすべての種類の task の候補を作れる。
@id("allowlisted-people-create-candidates")
permit (
  principal in Formica::Group::"allowlist",
  action == Formica::Action::"create_candidate",
  resource
);

// Sentry と CloudWatch と、GitHub 自身の security の alert、既定のブランチの CI の失敗、Dependabot の version update の PR、
// GuardDuty と Security Hub の finding はシステムなので、修正と調査の候補だけを作れる。
@id("systems-create-fix-and-investigation")
// GitHub の bot も System::"github" として届くが、候補は作れない。security の alert は connector が github-security と名乗る。
permit (
  principal is Formica::System,
  action == Formica::Action::"create_candidate",
  resource
)
when {
  (principal == Formica::System::"sentry" || principal == Formica::System::"cloudwatch" || principal == Formica::System::"github-security" ||
   principal == Formica::System::"github-ci" || principal == Formica::System::"dependabot" || principal == Formica::System::"aws-security") &&
  [Formica::CandidateKind::"fix", Formica::CandidateKind::"investigation"].contains(resource)
};

// 役割ごとに使えるツールの束。Agent の YAML で選んだツールも、ここに無ければ呼べない。
@id("roles-call-their-tool-groups")
permit (
  principal,
  action == Formica::Action::"call_tool",
  resource
)
when { resource in Formica::ToolGroup::"common" };

// 計画を立て、コードを書き、改善を選ぶ役割は、web で今の文書を確かめられる。triage と judge と QA には許さない。
@id("roles-read-the-web")
permit (
  principal,
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"web"
)
when { [Formica::Role::"pm", Formica::Role::"planner", Formica::Role::"builder", Formica::Role::"outer", Formica::Role::"meta", Formica::Role::"secretary"].contains(principal) };

// secretary は、記憶を辿り、予定を置き、formica に頼む。開発の役割の道具は持たない。
@id("secretary-tools")
permit (
  principal == Formica::Role::"secretary",
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"secretary"
);

@id("builder-tools")
permit (
  principal == Formica::Role::"builder",
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"coding"
);

// 起動した製品を sandbox のブラウザで歩き回り、スクショを撮って確かめるのは、作る builder と確かめる judge。
@id("builder-and-judge-verify-in-the-browser")
permit (
  principal,
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"verifying"
)
when { [Formica::Role::"builder", Formica::Role::"judge"].contains(principal) };

// builder の役割の会話は、Issue を取って作業の session に頼み、PR を直し、手を引く。
@id("builder-takes-work")
permit (
  principal == Formica::Role::"builder",
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"building"
);

@id("planner-tools")
permit (
  principal == Formica::Role::"planner",
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"planning"
);

// planner は仕様とコードを読んで手順に分け、judge は変更が tenets を守っているかを読んで確かめるので、読むだけの道具は使える。
// 書く道具と bash は使えない。
@id("planner-reads-code")
permit (
  principal,
  action == Formica::Action::"call_tool",
  resource
)
when { [Formica::Role::"planner", Formica::Role::"judge"].contains(principal) && [Formica::Tool::"read", Formica::Tool::"grep", Formica::Tool::"find"].contains(resource) };

@id("judge-tools")
permit (
  principal == Formica::Role::"judge",
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"judging"
);

@id("qa-tools")
permit (
  principal == Formica::Role::"qa",
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"qa"
);

@id("triage-tools")
permit (
  principal == Formica::Role::"triage",
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"triage"
);

@id("pm-tools")
permit (
  principal == Formica::Role::"pm",
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"pm"
);

@id("outer-tools")
permit (
  principal == Formica::Role::"outer",
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"outer"
);

@id("meta-tools")
permit (
  principal == Formica::Role::"meta",
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"coding"
);

@id("meta-own-tools")
permit (
  principal == Formica::Role::"meta",
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"meta"
);

// 改善のループは、Inner Loop の結果と設定の履歴を読める。
@id("improvement-loops-read-history")
permit (
  principal,
  action == Formica::Action::"call_tool",
  resource in Formica::ToolGroup::"improvement"
)
when { [Formica::Role::"outer", Formica::Role::"meta"].contains(principal) };

// holdout を読めるのは judge だけ。builder が scenario を読めば、採点を当てにいく実装ができてしまう。
@id("only-judge-reads-holdout")
forbid (
  principal,
  action == Formica::Action::"call_tool",
  resource
)
when { resource.readsHoldout }
unless { principal == Formica::Role::"judge" };

// 停止スイッチが入っているループでは、どのツールも呼べない。
@id("stop-switch")
forbid (
  principal,
  action == Formica::Action::"call_tool",
  resource
)
when { context.stopped };

// GitHub には allowlist のリポジトリにだけ書く。
// 役割は人間の同僚と同じく、GitHub の上で自分の仕事を名乗って進める。書けることは役割ごとに絞り、merge はどの役割にも
// 許さない。merge は branch の ruleset が求める CI と judge の approve がそろったときに GitHub が行う。
@id("builder-pushes-and-opens-pull-requests")
permit (
  principal,
  action in [Formica::Action::"github_push", Formica::Action::"github_create_pr"],
  resource
)
when { [Formica::Role::"builder", Formica::Role::"meta"].contains(principal) && resource.allowlisted };

@id("triage-and-pm-open-issues")
permit (
  principal,
  action == Formica::Action::"github_create_issue",
  resource
)
when { [Formica::Role::"triage", Formica::Role::"pm"].contains(principal) && resource.allowlisted };

@id("roles-label-issues")
permit (
  principal,
  action == Formica::Action::"github_label",
  resource
)
when { [Formica::Role::"triage", Formica::Role::"pm", Formica::Role::"planner", Formica::Role::"qa"].contains(principal) && resource.allowlisted };

// revert された PR の Issue は、merge で閉じている。改善された harness で作り直すため、PM だけがそれを開き直せる。
@id("pm-reopens-reverted-issues")
permit (
  principal == Formica::Role::"pm",
  action == Formica::Action::"github_reopen_issue",
  resource
)
when { resource.allowlisted };

@id("builder-and-pm-assign")
permit (
  principal,
  action == Formica::Action::"github_assign",
  resource
)
when { [Formica::Role::"builder", Formica::Role::"pm"].contains(principal) && resource.allowlisted };

@id("judge-reviews")
permit (
  principal == Formica::Role::"judge",
  action == Formica::Action::"github_review",
  resource
)
when { resource.allowlisted };

// Outer の改善役は、改善を待つ Issue に改善したことを書く。PM はそれを見て待ちを外す。
@id("roles-comment-on-issues-and-pull-requests")
permit (
  principal,
  action == Formica::Action::"github_comment",
  resource
)
when {
  [Formica::Role::"triage", Formica::Role::"pm", Formica::Role::"planner", Formica::Role::"qa", Formica::Role::"builder", Formica::Role::"outer", Formica::Role::"meta"].contains(principal) &&
  resource.allowlisted
};

// Slack では allowlist のチャンネルで、formica が関わったスレッドへの返信、週に一度の進捗、相談のスレッドだけを書く。
@id("slack-posts")
permit (
  principal,
  action == Formica::Action::"slack_post",
  resource
)
when {
  [Formica::Role::"triage", Formica::Role::"pm"].contains(principal) &&
  resource.allowlisted &&
  (context.involvedThread || context.weeklyProgress || context.consultation)
};

// Outlook は読むだけで、送らない。permit が無いので拒否されるが、意図を残すため明示する。
@id("never-send-mail")
forbid (
  principal,
  action == Formica::Action::"outlook_send",
  resource
);
