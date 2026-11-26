# Feature Specification: [FEATURE NAME]

<!--
  formica の spec の雛形。PM の write_spec はこの見出しの順で Issue にコメントする。
  Spec Kit の spec-template.md から User Scenarios & Testing の Acceptance Scenarios を外した。受け入れ条件は QA が Gherkin で
  書いて holdout に置く。PM が書いた受け入れ条件が builder に渡ると、holdout が成り立たないため。Given、When、Then の形の文も
  ここには書かない。
  Intent、Non-Goals、Boundaries は Addy Osmani の How to write a good spec for AI agents (2026-01-13) の、目的を書き出すことと
  Always、Ask first、Never の三段の境界に倣った。エージェントは目的を自分では作れないので、なぜやるかを PM が書く。
  Ask first に書いたことは builder への指示になる。そのうちファイルで言えるものは Ask first paths に CODEOWNERS と同じ書き方の
  パスで書く。そのパスに当たるファイルを変える PR は、固定層の rules の humanReview のパスと同じく、judge が approve せずに
  人間の Code Owner に回す。文だけの Ask first は judge がファイルに結び付けられないので、merge を止めない。
-->

## Intent

[誰の何が困っていて、やり終えると何が変わるか。数字で言えるなら数字で]

## User Stories

### User Story 1

[誰が、何をしたくて、それで何が得られるか]

## Requirements

### Functional Requirements

- FR-001 [システムが満たすこと]

## Success Criteria

- SC-001 [測れる成功の条件]

## Non-Goals

- [この Issue ではやらないこと。別の Issue に分けるもの]

## Boundaries

### Always

- [いつも守ること。例: 既存のコマンドの出力の形を変えない]

### Ask first

- [人間の Code Owner の承認が要る変更。例: products.json の形を変える]

### Ask first paths

- `[その変更が触るファイルの CODEOWNERS の形のパス。例: products.json]`

### Never

- [しないこと。例: 落ちているテストを消して通す]
