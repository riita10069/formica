# Feature Specification: Search products by part of their name

<!--
  PM が acme/shop の Issue に書く spec の例。受け入れ条件は書かない。QA が同じ Issue を読んで holdout に Gherkin で書く。
-->

## Intent

店頭の店員は、客に聞かれた商品を list の出力から目で探していて、商品が 200 を超えたいま一件に平均 40 秒かかっている。名前の一部で絞り込めれば、客を待たせる時間が数秒になる。

## User Stories

### User Story 1

店員として、商品名の一部を打って、当てはまる商品だけを一覧で見たい。客を待たせずに在庫と値段を答えられるから。

### User Story 2

店員として、大文字と小文字を気にせずに打ちたい。急いでいるときに打ち直さずに済むから。

## Requirements

### Functional Requirements

- FR-001 cli.js に search コマンドを足し、引数の文字列を名前に含む商品を list と同じ形で出す
- FR-002 大文字と小文字を区別せずに比べる
- FR-003 当てはまる商品が無ければ、何も出さずに終了コード 1 で終わる
- FR-004 引数が無ければ、使い方を標準エラーに出して終了コード 2 で終わる

## Success Criteria

- SC-001 200 件の products.json で、search の応答が 100 ミリ秒以内に返る
- SC-002 list の出力の形と、list の試験は変わらない

## Non-Goals

- 値段や在庫での絞り込み。別の Issue にする
- あいまい検索や読み仮名での検索

## Boundaries

### Always

- 新しい依存の package を足さずに、Node の標準のものだけで書く
- npm test が通る状態で commit する

### Ask first

- products.json の形を変えること。ほかの店舗の取り込みが読んでいる

### Ask first paths

- `products.json`

### Never

- 落ちている試験を消したり skip したりして通すこと
- list の出力の形を変えること
